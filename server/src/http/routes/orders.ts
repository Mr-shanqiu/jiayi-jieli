import { Router } from "express";
import { z } from "zod";
import { sendData } from "../respond.ts";
import { AppError } from "../errors.ts";
import { requireActiveAccount, requireAuth } from "../middleware/auth.ts";
import {
  cancelOrderSchema,
  createOrderSchema,
  orderVersionSchema,
  rejectOrderSchema,
  updateDeliverySchema,
} from "../../domain/orderInput.ts";
import {
  approveOrder,
  cancelOrder,
  createOrder,
  getOrderForParticipant,
  hashRequest,
  listOrders,
  rejectOrder,
  updateOrderDelivery,
} from "../../services/order.ts";
import { ACTIVE_ORDER_STATES } from "../../domain/order.ts";

/**
 * 申请与订单路由（T-07 覆盖创建、审批、拒绝、取消、交付信息与查询）。
 * 支付、履约、验收在 T-09/T-10 继续。
 */
export const ordersRouter: Router = Router();

const idempotencyHeader = z.string().uuid();

ordersRouter.post("/orders", requireAuth, requireActiveAccount, async (req, res) => {
  const key = idempotencyHeader.safeParse(req.get("idempotency-key"));
  if (!key.success) {
    throw new AppError("VALIDATION_FAILED", {
      fieldErrors: { "Idempotency-Key": "写请求必须携带客户端生成的 UUID。" },
    });
  }
  const body = createOrderSchema.parse(req.body);
  const result = await createOrder({
    borrowerId: req.auth!.user.id,
    idempotencyKey: key.data,
    body,
    requestHash: hashRequest(body),
    requestId: req.requestId,
  });
  sendData(res, result.order, result.idempotentReplay ? 200 : 201);
});

const listQuery = z
  .object({
    role: z.enum(["borrower", "owner"]).default("borrower"),
    state: z.enum([...ACTIVE_ORDER_STATES, "COMPLETED", "REJECTED", "CANCELLED", "EXPIRED"]).optional(),
    cursor: z.string().max(512).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict();

ordersRouter.get("/orders", requireAuth, async (req, res) => {
  const query = listQuery.parse(req.query);
  sendData(res, await listOrders({ userId: req.auth!.user.id, ...query }));
});

ordersRouter.get("/orders/:id", requireAuth, async (req, res) => {
  sendData(res, await getOrderForParticipant(String(req.params.id), req.auth!.user.id));
});

ordersRouter.post("/orders/:id/approve", requireAuth, requireActiveAccount, async (req, res) => {
  const body = orderVersionSchema.parse(req.body);
  const result = await approveOrder({
    orderId: String(req.params.id),
    ownerId: req.auth!.user.id,
    expectedVersion: body.expectedVersion,
    requestId: req.requestId,
  });
  sendData(res, result);
});

ordersRouter.post("/orders/:id/reject", requireAuth, async (req, res) => {
  const body = rejectOrderSchema.parse(req.body);
  const result = await rejectOrder({
    orderId: String(req.params.id),
    ownerId: req.auth!.user.id,
    expectedVersion: body.expectedVersion,
    reason: body.reason,
    requestId: req.requestId,
  });
  sendData(res, result);
});

ordersRouter.post("/orders/:id/cancel", requireAuth, async (req, res) => {
  const body = cancelOrderSchema.parse(req.body);
  const result = await cancelOrder({
    orderId: String(req.params.id),
    actorId: req.auth!.user.id,
    expectedVersion: body.expectedVersion,
    reasonCode: body.reasonCode,
    note: body.note,
    requestId: req.requestId,
  });
  sendData(res, result);
});

ordersRouter.patch("/orders/:id/delivery", requireAuth, async (req, res) => {
  const body = updateDeliverySchema.parse(req.body);
  const result = await updateOrderDelivery({
    orderId: String(req.params.id),
    borrowerId: req.auth!.user.id,
    expectedVersion: body.expectedVersion,
    addressId: body.addressId,
    meetupArea: body.meetupArea,
  });
  sendData(res, result);
});
