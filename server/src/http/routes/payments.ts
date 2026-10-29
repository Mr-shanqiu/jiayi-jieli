import { Router } from "express";
import { z } from "zod";
import { sendData } from "../respond.ts";
import { AppError } from "../errors.ts";
import { requireAuth } from "../middleware/auth.ts";
import { getConfig } from "../../config.ts";
import {
  cancelConfirmedBeforeDispatch,
  confirmZeroAmountOrder,
  createPaymentIntent,
  getOrderPayments,
  handlePaymentNotification,
  requestRefund,
  syncPaymentStatus,
} from "../../services/funds.ts";
import { getPaymentProvider, MockPaymentProvider } from "../../providers/payment.ts";

/**
 * 支付、退款与资金查询（T-08/T-09）。
 *
 * 安全约定：
 * - 金额从不从请求读取；只按订单快照。
 * - mock 控制与回调端点只在非 production 注册；生产环境这些路径不存在（AC-066）。
 * - 回调先验签，再推进；不合法签名返回 400 但内容不泄露密钥信息。
 */
export const paymentsRouter: Router = Router();

const intentSchema = z
  .object({
    expectedVersion: z.number().int().nonnegative(),
    clientType: z.enum(["WEB", "MOBILE_WEB", "WECHAT"]).default("WEB"),
    returnPath: z.string().trim().min(1).max(200),
  })
  .strict();

paymentsRouter.post("/orders/:id/payments", requireAuth, async (req, res) => {
  const body = intentSchema.parse(req.body);
  const result = await createPaymentIntent({
    orderId: String(req.params.id),
    borrowerId: req.auth!.user.id,
    expectedVersion: body.expectedVersion,
    clientType: body.clientType,
    returnPath: body.returnPath,
    requestId: req.requestId,
  });
  sendData(res, result, result.reused ? 200 : 201);
});

paymentsRouter.get("/orders/:id/payment-status", requireAuth, async (req, res) => {
  const result = await syncPaymentStatus({
    orderId: String(req.params.id),
    userId: req.auth!.user.id,
    requestId: req.requestId,
  });
  sendData(res, result);
});

paymentsRouter.post("/orders/:id/confirm-zero", requireAuth, async (req, res) => {
  const body = z
    .object({ expectedVersion: z.number().int().nonnegative(), acceptedPolicyVersion: z.string().trim().min(1).max(40) })
    .strict()
    .parse(req.body);
  const result = await confirmZeroAmountOrder({
    orderId: String(req.params.id),
    borrowerId: req.auth!.user.id,
    expectedVersion: body.expectedVersion,
    acceptedPolicyVersion: body.acceptedPolicyVersion,
    requestId: req.requestId,
  });
  sendData(res, result);
});

paymentsRouter.post("/orders/:id/cancel-confirmed", requireAuth, async (req, res) => {
  const body = z
    .object({
      expectedVersion: z.number().int().nonnegative(),
      reasonCode: z.enum(["CHANGED_PLAN", "NO_LONGER_NEEDED", "FOUND_OTHER_DRESS", "OWNER_REQUEST", "OTHER"]),
    })
    .strict()
    .parse(req.body);
  const result = await cancelConfirmedBeforeDispatch({
    orderId: String(req.params.id),
    actorId: req.auth!.user.id,
    expectedVersion: body.expectedVersion,
    reasonCode: body.reasonCode,
    requestId: req.requestId,
  });
  sendData(res, result);
});

paymentsRouter.get("/orders/:id/funds", requireAuth, async (req, res) => {
  sendData(res, await getOrderPayments(String(req.params.id), req.auth!.user.id));
});

/* ------------------------------ mock 渠道 ------------------------------ */

/**
 * 模拟渠道回调端点。只在非 production 挂载；生产环境即使配置误留也不会存在。
 * 签名用 mock provider 的共享密钥；测试与开发脚本都走这里，确保验签与去重逻辑被真实执行。
 */
paymentsRouter.post("/payments/mock/notify", async (req, res) => {
  if (getConfig().isProduction) throw new AppError("RESOURCE_NOT_FOUND");
  const provider = getPaymentProvider();
  if (!(provider instanceof MockPaymentProvider)) throw new AppError("RESOURCE_NOT_FOUND");
  const rawBody = JSON.stringify(req.body ?? {});
  const notification = provider.parseNotification({ headers: req.headers, rawBody });
  const result = await handlePaymentNotification(notification, { requestId: req.requestId });
  if (!result.accepted) {
    res.status(400).json({ error: { code: "PAYMENT_UNVERIFIED", message: "回调未通过验签。" } });
    return;
  }
  sendData(res, result);
});

/**
 * 开发/测试辅助：模拟“借用者完成付款”。
 * 这不是正式渠道，只在非 production 可用，内部仍然生成签名回调并走同一处理链路。
 */
paymentsRouter.post("/payments/mock/pay", requireAuth, async (req, res) => {
  if (getConfig().isProduction) throw new AppError("RESOURCE_NOT_FOUND");
  const provider = getPaymentProvider();
  if (!(provider instanceof MockPaymentProvider)) throw new AppError("RESOURCE_NOT_FOUND");
  const body = z.object({ orderId: z.string().uuid() }).strict().parse(req.body);

  const { query } = await import("../../db/client.ts");
  const payment = await query<{
    merchant_reference: string;
    amount_fen: string;
    currency: string;
    state: string;
    borrower_id: string;
  }>(
    `SELECT p.merchant_reference, p.amount_fen, p.currency, p.state, o.borrower_id
     FROM payments p JOIN orders o ON o.id = p.order_id
     WHERE p.order_id=$1 AND p.state IN ('CREATED','PENDING') ORDER BY p.created_at DESC LIMIT 1`,
    [body.orderId],
  );
  const row = payment.rows[0];
  if (!row) throw new AppError("ORDER_STATE_CONFLICT", { message: "这笔订单没有待支付的渠道意图。" });
  if (row.borrower_id !== req.auth!.user.id) throw new AppError("RESOURCE_NOT_FOUND");

  const signed = provider.signNotification({
    eventKey: `mock-pay:${row.merchant_reference}`,
    eventType: "PAYMENT_SUCCEEDED",
    merchantReference: row.merchant_reference,
    providerTransactionId: `mock_txn_${Date.now()}`,
    amountFen: Number(row.amount_fen),
    currency: row.currency,
    occurredAt: new Date(),
  });
  const notification = provider.parseNotification({ headers: signed.headers, rawBody: signed.body });
  const result = await handlePaymentNotification(notification, { requestId: req.requestId });
  sendData(res, { ...result, mock: true });
});

/** 开发辅助：模拟渠道退款回调（用于验证“处理中 → 成功”的真实推进链路）。 */
paymentsRouter.post("/payments/mock/refund-notify", async (req, res) => {
  if (getConfig().isProduction) throw new AppError("RESOURCE_NOT_FOUND");
  const provider = getPaymentProvider();
  if (!(provider instanceof MockPaymentProvider)) throw new AppError("RESOURCE_NOT_FOUND");
  const body = z.object({ merchantRefundNo: z.string().min(1) }).strict().parse(req.body);
  const { query } = await import("../../db/client.ts");
  const refund = await query<{ merchant_refund_no: string; total_fen: string; merchant_reference: string }>(
    `SELECT r.merchant_refund_no, r.total_fen, p.merchant_reference
     FROM refunds r JOIN payments p ON p.id=r.payment_id WHERE r.merchant_refund_no=$1`,
    [body.merchantRefundNo],
  );
  const row = refund.rows[0];
  if (!row) throw new AppError("RESOURCE_NOT_FOUND");
  const signed = provider.signNotification({
    eventKey: `mock-refund:${row.merchant_refund_no}`,
    eventType: "REFUND_SUCCEEDED",
    merchantReference: row.merchant_reference,
    providerTransactionId: null,
    amountFen: Number(row.total_fen),
    currency: "CNY",
    occurredAt: new Date(),
    refundReference: row.merchant_refund_no,
    refundFen: Number(row.total_fen),
  });
  const notification = provider.parseNotification({ headers: signed.headers, rawBody: signed.body });
  const result = await handlePaymentNotification(notification, { requestId: req.requestId });
  sendData(res, { ...result, mock: true });
});

/* ------------------------------ 测试/演示辅助 ------------------------------ */

/** 仅在 development 可用的“触发退款”，便于在没有后台前验证资金链路。 */
paymentsRouter.post("/payments/mock/refund", requireAuth, async (req, res) => {
  if (getConfig().isProduction) throw new AppError("RESOURCE_NOT_FOUND");
  const body = z
    .object({
      orderId: z.string().uuid(),
      purpose: z.string().min(1).max(40),
      items: z
        .array(z.object({ componentType: z.enum(["CLEANING", "DEPOSIT"]), amountFen: z.number().int().positive() }))
        .min(1),
    })
    .strict()
    .parse(req.body);
  const result = await requestRefund({
    orderId: body.orderId,
    reasonCode: "MANUAL_TEST",
    requestedBy: req.auth!.user.id,
    items: body.items,
    purpose: body.purpose,
  });
  sendData(res, result);
});
