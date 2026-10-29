import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { query, withTransaction } from "../db/client.ts";
import { AppError } from "../http/errors.ts";
import { getPaymentProvider } from "../providers/payment.ts";
import type { PaymentNotification, PaymentProvider } from "../providers/payment.ts";
import { writeAudit } from "./audit.ts";
import { notify } from "./notify.ts";
import { writeOrderEvent } from "../domain/order.ts";
import { isoDate } from "../util/time.ts";

/**
 * 资金内核（T-08）。
 *
 * 不变量（ENGINEERING 5.1）：
 * 1. 每个组件（清洗 / 押金）独立守恒：
 *      available = received_fen − Σ allocation(amount) where state in {RESERVED, IN_FLIGHT, SUCCEEDED}
 *    所有分配都在锁住 fund_components 行的事务里计算，杜绝并发超退（AC-061）。
 * 2. 支付成功只推进一次：以渠道事件键唯一 + 订单行锁 + 状态检查实现（AC-048/049）。
 * 3. 回调必须先验签、再核商户/币种/金额；不合法只记录异常，不确认订单、不入正常账（AC-050）。
 * 4. 账本只追加：借贷平衡的成对分录，纠错写冲正（AC-063）。
 * 5. 退款业务号由本地生成且唯一；UNKNOWN 只查询同一业务号，不另建退款（AC-060/108）。
 */

export interface LedgerLeg {
  accountCode: string;
  debitFen?: number;
  creditFen?: number;
}

/** 会计科目（代收模式下的最小可用科目集，最终科目以财务确认的渠道结构为准）。 */
export const ACCOUNTS = {
  CHANNEL_RECEIVABLE: "CHANNEL_RECEIVABLE", // 渠道待核对资产（已收、待结算/退款）
  DEPOSIT_LIABILITY: "DEPOSIT_LIABILITY", // 待退押金
  CLEANING_LIABILITY: "CLEANING_LIABILITY", // 待处理清洗款
  CLEANING_PAYABLE: "CLEANING_PAYABLE", // 应付出借者清洗款
  COMPENSATION_PAYABLE: "COMPENSATION_PAYABLE", // 应付赔付
  REFUND_PAYABLE: "REFUND_PAYABLE", // 应付退款（已决定退但渠道未确认）
} as const;

export type AccountCode = (typeof ACCOUNTS)[keyof typeof ACCOUNTS];

/** 追加一对或多对借贷分录。调用方必须保证借贷相等。 */
export async function postLedger(
  client: PoolClient,
  input: {
    eventType: string;
    legs: LedgerLeg[];
    paymentId?: string | null;
    allocationId?: string | null;
    externalReference?: string | null;
    transactionGroupId?: string;
  },
): Promise<string> {
  const groupId = input.transactionGroupId ?? randomUUID();
  let debit = 0;
  let credit = 0;
  for (const leg of input.legs) {
    debit += leg.debitFen ?? 0;
    credit += leg.creditFen ?? 0;
  }
  if (debit !== credit || debit <= 0) {
    throw new AppError("INTERNAL_ERROR", { message: `账本分录不平衡：借 ${debit} / 贷 ${credit}` });
  }
  for (const leg of input.legs) {
    const d = leg.debitFen ?? 0;
    const c = leg.creditFen ?? 0;
    if ((d > 0) === (c > 0)) {
      throw new AppError("INTERNAL_ERROR", { message: "每条分录必须有且只有一侧金额" });
    }
    await client.query(
      `INSERT INTO ledger_entries
        (transaction_group_id, account_code, debit_fen, credit_fen, payment_id, allocation_id, external_reference, event_type)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [groupId, leg.accountCode, d, c, input.paymentId ?? null, input.allocationId ?? null, input.externalReference ?? null, input.eventType],
    );
  }
  return groupId;
}

/** 组件可用余额：实收 − 有效分配（RESERVED/IN_FLIGHT/SUCCEEDED）。必须在锁定组件行后调用。 */
export async function componentAvailable(
  client: PoolClient,
  componentId: string,
): Promise<{ receivedFen: number; allocatedFen: number; availableFen: number }> {
  const component = await client.query<{ received_fen: string }>(
    `SELECT received_fen FROM fund_components WHERE id=$1`,
    [componentId],
  );
  if (!component.rowCount) throw new AppError("RESOURCE_NOT_FOUND");
  const allocated = await client.query<{ total: string | null }>(
    `SELECT COALESCE(sum(amount_fen),0)::text AS total FROM fund_allocations
     WHERE component_id=$1 AND state IN ('RESERVED','IN_FLIGHT','SUCCEEDED')`,
    [componentId],
  );
  const receivedFen = Number(component.rows[0]!.received_fen);
  const allocatedFen = Number(allocated.rows[0]!.total ?? 0);
  return { receivedFen, allocatedFen, availableFen: receivedFen - allocatedFen };
}

/**
 * 争议保留合计：这些押金已被争议占用，不能再用作其他退款。
 * 与 reserveAllocation 的 extraHeldFen 配合，保证“保留 + 其他退款 ≤ 实收”。
 */
export async function openDisputeHeldFen(client: PoolClient, orderId: string): Promise<number> {
  const result = await client.query<{ held: string | null }>(
    `SELECT COALESCE(sum(d.reserved_deposit_fen),0)::text AS held
     FROM disputes d JOIN orders o ON o.id = d.order_id
     WHERE o.id=$1 AND d.state IN ('OPEN','NEGOTIATING','AGREED','REFUNDING')`,
    [orderId],
  );
  return Number(result.rows[0]?.held ?? 0);
}

/** 在组件行锁内创建分配，超额直接拒绝（AC-061）。 */
export async function reserveAllocation(
  client: PoolClient,
  input: {
    componentId: string;
    kind: "REFUND" | "CLEANING_SETTLEMENT" | "COMPENSATION";
    amountFen: number;
    businessRef: string;
    createdBy?: string | null;
    reason?: string;
    /** 争议保留会占用可用余额但不属于分配，需要在同一把锁内扣除。 */
    extraHeldFen?: number;
  },
): Promise<{ allocationId: string; availableFen: number }> {
  if (!Number.isInteger(input.amountFen) || input.amountFen <= 0) {
    throw new AppError("DISPUTE_AMOUNT_INVALID", { message: "金额必须是正整数分。" });
  }
  // 锁组件行：与所有退款/结算/赔付共享同一顺序，避免并发超退。
  await client.query(`SELECT id FROM fund_components WHERE id=$1 FOR UPDATE`, [input.componentId]);
  const state = await componentAvailable(client, input.componentId);
  const held = input.extraHeldFen ?? 0;
  if (input.amountFen > state.availableFen - held) {
    throw new AppError("FUNDS_INSUFFICIENT", {
      message: `可用余额不足：实收 ${state.receivedFen} 分，已分配 ${state.allocatedFen} 分${
        held > 0 ? `，争议保留 ${held} 分` : ""
      }。`,
    });
  }
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO fund_allocations (component_id, kind, amount_fen, state, business_ref, created_by, reason)
     VALUES ($1,$2,$3,'RESERVED',$4,$5,$6)
     RETURNING id`,
    [input.componentId, input.kind, input.amountFen, input.businessRef, input.createdBy ?? null, input.reason ?? null],
  );
  return { allocationId: inserted.rows[0]!.id, availableFen: state.availableFen - input.amountFen };
}

export interface PaymentView {
  id: string;
  orderId: string;
  state: string;
  amountFen: number;
  currency: string;
  provider: string;
  merchantReference: string;
  expiresAt: string;
  paidAt: string | null;
  createdAt: string;
}

function toPaymentView(row: {
  id: string;
  order_id: string;
  state: string;
  amount_fen: string | number;
  currency: string;
  provider: string;
  merchant_reference: string;
  expires_at: Date;
  paid_at: Date | null;
  created_at: Date;
}): PaymentView {
  return {
    id: row.id,
    orderId: row.order_id,
    state: row.state,
    amountFen: Number(row.amount_fen),
    currency: row.currency,
    provider: row.provider,
    merchantReference: row.merchant_reference,
    expiresAt: new Date(row.expires_at).toISOString(),
    paidAt: row.paid_at ? new Date(row.paid_at).toISOString() : null,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

const PAYMENT_COLUMNS = `id, order_id, state, amount_fen, currency, provider, merchant_reference, expires_at, paid_at, created_at`;

/**
 * 创建（或复用）支付意图。
 * - 金额只能来自订单报价快照，客户端传什么都会被忽略（AC-045）。
 * - 同单只允许一笔未结束支付意图（数据库部分唯一索引兜底）；并发请求返回同一笔（AC-046）。
 * - 订单必须属于本人且在待支付状态、保留有效。
 */
export async function createPaymentIntent(input: {
  orderId: string;
  borrowerId: string;
  expectedVersion: number;
  clientType: "WEB" | "MOBILE_WEB" | "WECHAT";
  returnPath: string;
  requestId?: string;
  now?: Date;
  provider?: PaymentProvider;
}): Promise<{ payment: PaymentView; reused: boolean; clientParams: Record<string, string>; zeroAmount: boolean }> {
  const now = input.now ?? new Date();
  const provider = input.provider ?? getPaymentProvider();

  const prepared = await withTransaction(async (client) => {
    const order = await client.query<{
      id: string;
      borrower_id: string;
      state: string;
      version: string;
      hold_expires_at: Date | null;
      quote_snapshot_json: { totalFen: number; depositFen: number; cleaningCapFen: number; currency: string };
    }>(
      `SELECT id, borrower_id, state, version, hold_expires_at, quote_snapshot_json
       FROM orders WHERE id=$1 FOR UPDATE`,
      [input.orderId],
    );
    const row = order.rows[0];
    if (!row || row.borrower_id !== input.borrowerId) throw new AppError("RESOURCE_NOT_FOUND");
    if (Number(row.version) !== input.expectedVersion) throw new AppError("VERSION_CONFLICT");
    if (row.state !== "AWAITING_PAYMENT") {
      throw new AppError("ORDER_STATE_CONFLICT", {
        message: row.state === "CONFIRMED" ? "这笔订单已经支付确认。" : "当前订单不在待支付状态。",
      });
    }
    if (!row.hold_expires_at || new Date(row.hold_expires_at).getTime() <= now.getTime()) {
      throw new AppError("HOLD_EXPIRED", { message: "档期保留已结束，正在确认支付结果；请刷新后再看。" });
    }

    const existing = await client.query<Parameters<typeof toPaymentView>[0]>(
      `SELECT ${PAYMENT_COLUMNS} FROM payments
       WHERE order_id=$1 AND state IN ('CREATED','PENDING','CLOSING')`,
      [input.orderId],
    );
    if (existing.rowCount) {
      return { payment: toPaymentView(existing.rows[0]!), reused: true, amountFen: Number(existing.rows[0]!.amount_fen) };
    }

    const amountFen = Number(row.quote_snapshot_json.totalFen);
    const paymentId = randomUUID();
    const merchantReference = `JY${input.orderId.replace(/-/g, "").slice(0, 12).toUpperCase()}${Date.now().toString(36).toUpperCase()}`;
    const expiresAt = new Date(row.hold_expires_at);

    if (amountFen === 0) {
      // 零元订单不创建渠道交易，也不假装有支付（AC-058）。
      return { payment: null, reused: false, amountFen: 0, orderId: input.orderId, zeroAmount: true, paymentId, merchantReference, expiresAt };
    }

    await client.query(
      `INSERT INTO payments (id, order_id, provider, merchant_reference, amount_fen, currency, state, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,'CREATED',$7)`,
      [paymentId, input.orderId, provider.name, merchantReference, amountFen, row.quote_snapshot_json.currency ?? "CNY", expiresAt.toISOString()],
    );
    const saved = await client.query<Parameters<typeof toPaymentView>[0]>(`SELECT ${PAYMENT_COLUMNS} FROM payments WHERE id=$1`, [
      paymentId,
    ]);
    return { payment: toPaymentView(saved.rows[0]!), reused: false, amountFen };
  });

  if (prepared.amountFen === 0) {
    return {
      payment: {
        id: prepared.paymentId!,
        orderId: input.orderId,
        state: "ZERO_AMOUNT",
        amountFen: 0,
        currency: "CNY",
        provider: "none",
        merchantReference: prepared.merchantReference!,
        expiresAt: prepared.expiresAt!.toISOString(),
        paidAt: null,
        createdAt: now.toISOString(),
      },
      reused: false,
      clientParams: {},
      zeroAmount: true,
    };
  }

  // 渠道调用在事务外：失败只影响这笔意图，不会回滚已提交的支付记录。
  try {
    const intent = await provider.createIntent({
      merchantReference: prepared.payment!.merchantReference,
      amountFen: prepared.amountFen,
      currency: "CNY",
      description: `嫁衣接力订单 ${prepared.payment!.orderId}`,
      returnPath: input.returnPath,
    });
    await query(
      `UPDATE payments SET state=$2, updated_at=now(), metadata_redacted = metadata_redacted || $3::jsonb
       WHERE id=$1 AND state='CREATED'`,
      [prepared.payment!.id, intent.state === "PAID" ? "PENDING" : intent.state === "FAILED" ? "FAILED" : "PENDING", JSON.stringify({ clientType: input.clientType })],
    );
    const refreshed = await query<Parameters<typeof toPaymentView>[0]>(`SELECT ${PAYMENT_COLUMNS} FROM payments WHERE id=$1`, [
      prepared.payment!.id,
    ]);
    return {
      payment: toPaymentView(refreshed.rows[0]!),
      reused: prepared.reused,
      clientParams: intent.clientParams,
      zeroAmount: false,
    };
  } catch (error) {
    await query(`UPDATE payments SET state='FAILED', updated_at=now() WHERE id=$1 AND state='CREATED'`, [prepared.payment!.id]);
    throw new AppError("PROVIDER_UNAVAILABLE", {
      message: "支付渠道暂时不可用，这笔订单没有被扣款。可以稍后重试。",
      retryable: true,
    });
  }
}

/**
 * 应用“支付成功”事实。可被回调处理器与主动查询共用，二者并发也只推进一次。
 *
 * 返回 paid=true 表示本次调用完成了入账（首次），false 表示此前已处理。
 */
export async function applyPaidResult(input: {
  merchantReference: string;
  providerTransactionId: string | null;
  amountFen: number;
  currency: string;
  paidAt: Date;
  source: string;
  requestId?: string;
}): Promise<{ applied: boolean; orderId: string; state: string; lateRefundRequired: boolean }> {
  return withTransaction(async (client) => {
    const payment = await client.query<{
      id: string;
      order_id: string;
      state: string;
      amount_fen: string;
      currency: string;
      provider_transaction_id: string | null;
    }>(
      `SELECT id, order_id, state, amount_fen, currency, provider_transaction_id
       FROM payments WHERE merchant_reference=$1 FOR UPDATE`,
      [input.merchantReference],
    );
    const row = payment.rows[0];
    if (!row) throw new AppError("RESOURCE_NOT_FOUND", { message: "未知的支付业务号" });

    // 金额/币种不符：记录安全异常，不入正常账（AC-050）。
    if (Number(row.amount_fen) !== input.amountFen || row.currency !== input.currency) {
      await recordPaymentEvent(client, {
        provider: "mock",
        externalEventKey: `mismatch:${input.merchantReference}:${input.providerTransactionId ?? "none"}:${input.amountFen}`,
        signatureVerified: true,
        payloadDigest: `${input.amountFen}:${input.currency}`,
        processingError: `金额或币种不符：本地 ${row.amount_fen} ${row.currency}，渠道 ${input.amountFen} ${input.currency}`,
      });
      throw new AppError("PAYMENT_UNVERIFIED", { message: "支付金额与订单不一致，已转入人工核对，订单不会确认。" });
    }

    if (row.state === "PAID") {
      return { applied: false, orderId: row.order_id, state: "PAID", lateRefundRequired: false };
    }

    const order = await client.query<{
      id: string;
      state: string;
      hold_expires_at: Date | null;
      quote_snapshot_json: { cleaningCapFen: number; depositFen: number; totalFen: number };
      borrower_id: string;
      owner_id: string;
    }>(
      `SELECT id, state, hold_expires_at, quote_snapshot_json, borrower_id, owner_id
       FROM orders WHERE id=$1 FOR UPDATE`,
      [row.order_id],
    );
    const orderRow = order.rows[0]!;

    await client.query(
      `UPDATE payments SET state='PAID', paid_at=$2, provider_transaction_id=$3, updated_at=now() WHERE id=$1`,
      [row.id, input.paidAt.toISOString(), input.providerTransactionId],
    );

    // 组件入账：金额之和等于实收（快照拆分，不接受渠道额外金额）。
    const snapshot = orderRow.quote_snapshot_json;
    const cleaningFen = Number(snapshot.cleaningCapFen);
    const depositFen = Number(snapshot.depositFen);
    if (cleaningFen + depositFen !== Number(row.amount_fen)) {
      throw new AppError("INTERNAL_ERROR", { message: "订单快照金额与支付金额不一致" });
    }
    for (const [type, fen] of [
      ["CLEANING", cleaningFen],
      ["DEPOSIT", depositFen],
    ] as const) {
      if (fen > 0) {
        await client.query(
          `INSERT INTO fund_components (payment_id, component_type, received_fen)
           VALUES ($1,$2,$3)
           ON CONFLICT (payment_id, component_type) DO NOTHING`,
          [row.id, type, fen],
        );
      }
    }

    // 账本：借记渠道资产，贷记押金与清洗负债。
    const legs: LedgerLeg[] = [{ accountCode: ACCOUNTS.CHANNEL_RECEIVABLE, debitFen: Number(row.amount_fen) }];
    if (depositFen > 0) legs.push({ accountCode: ACCOUNTS.DEPOSIT_LIABILITY, creditFen: depositFen });
    if (cleaningFen > 0) legs.push({ accountCode: ACCOUNTS.CLEANING_LIABILITY, creditFen: cleaningFen });
    await postLedger(client, {
      eventType: "PAYMENT_RECEIVED",
      legs,
      paymentId: row.id,
      externalReference: input.providerTransactionId,
    });

    const holdValid =
      orderRow.state === "AWAITING_PAYMENT" &&
      orderRow.hold_expires_at !== null &&
      new Date(orderRow.hold_expires_at).getTime() > input.paidAt.getTime();

    if (holdValid) {
      await client.query(`UPDATE orders SET state='CONFIRMED', version=version+1 WHERE id=$1`, [orderRow.id]);
      await client.query(`UPDATE reservations SET state='CONFIRMED', expires_at=NULL WHERE order_id=$1 AND state='HOLD'`, [
        orderRow.id,
      ]);
      // 已确认但未发出：物态仍为 READY（占用由 reservations 表达）；发出时才转为流转中。
      await writeOrderEvent(client, {
        orderId: orderRow.id,
        eventKey: `order-paid:${orderRow.id}`,
        fromState: "AWAITING_PAYMENT",
        toState: "CONFIRMED",
        eventType: "ORDER_PAID",
        actorType: "SYSTEM",
        reason: input.source,
      });
      await notify(client, {
        userId: orderRow.borrower_id,
        eventKey: `order-paid:${orderRow.id}`,
        title: "支付已确认",
        body: "衣主会按计划寄出礼服；寄出后可在这里查看物流与交付信息。",
        targetPath: "/me/borrowing",
      });
      await notify(client, {
        userId: orderRow.owner_id,
        eventKey: `order-paid-owner:${orderRow.id}`,
        title: "借用者已完成支付",
        body: "请按计划日期前发出礼服，并在发出后填写物流或交付信息。",
        targetPath: "/me/lending",
      });
      await client.query(
        `UPDATE scheduled_jobs SET state='DONE' WHERE job_key=$1 AND state='PENDING'`,
        [`order-hold-expiry:${orderRow.id}`],
      );
      return { applied: true, orderId: orderRow.id, state: "CONFIRMED", lateRefundRequired: false };
    }

    // 晚到付款：真实收款照实入账，但不恢复订单/占用，全额原路退回（AC-054）。
    await client.query(
      `UPDATE orders SET state = CASE WHEN state='AWAITING_PAYMENT' THEN 'CANCELLED' ELSE state END,
         cancellation_reason=COALESCE(cancellation_reason,'PAID_AFTER_HOLD'), version=version+1
       WHERE id=$1`,
      [orderRow.id],
    );
    await client.query(`UPDATE reservations SET state='RELEASED', released_at=now() WHERE order_id=$1 AND state IN ('HOLD','RELEASE_PENDING')`, [
      orderRow.id,
    ]);
    await writeOrderEvent(client, {
      orderId: orderRow.id,
      eventKey: `order-late-paid:${orderRow.id}`,
      fromState: orderRow.state,
      toState: orderRow.state === "AWAITING_PAYMENT" ? "CANCELLED" : orderRow.state,
      eventType: "ORDER_PAID_AFTER_HOLD",
      actorType: "SYSTEM",
      reason: "LOCAL_REFUND_QUEUED",
    });
    await client.query(
      `INSERT INTO scheduled_jobs (job_key, job_type, resource_id, due_at, payload)
       VALUES ($1,'ORDER_LATE_PAYMENT_REFUND',$2,now(),$3) ON CONFLICT (job_key) DO NOTHING`,
      [`order-late-refund:${orderRow.id}`, orderRow.id, JSON.stringify({ orderId: orderRow.id, paymentId: row.id })],
    );
    await notify(client, {
      userId: orderRow.borrower_id,
      eventKey: `order-late-paid:${orderRow.id}`,
      title: "付款晚于档期保留时间",
      body: "这笔款项已收到，但档期已释放，我们会原路全额退回。退款到账前状态会显示处理中。",
      targetPath: "/me/borrowing",
    });
    return { applied: true, orderId: orderRow.id, state: "CANCELLED", lateRefundRequired: true };
  });
}

async function recordPaymentEvent(
  client: PoolClient,
  input: {
    provider: string;
    externalEventKey: string;
    signatureVerified: boolean;
    payloadDigest: string;
    processingError?: string;
  },
): Promise<boolean> {
  const inserted = await client.query(
    `INSERT INTO payment_events (provider, external_event_key, signature_verified, payload_digest, processing_error, processed_at)
     VALUES ($1,$2,$3,$4,$5, now())
     ON CONFLICT (provider, external_event_key) DO NOTHING
     RETURNING id`,
    [input.provider, input.externalEventKey, input.signatureVerified, input.payloadDigest, input.processingError ?? null],
  );
  return !!inserted.rowCount;
}

/**
 * 晚到付款的全额退款：订单已终结，钱必须原路退回（AC-054）。
 * 失败不影响已入账的收款事实，任务会按同一退款业务号重试。
 */
export async function dispatchLatePaymentRefund(orderId: string, requestId?: string): Promise<void> {
  const components = await query<{ component_type: string; received_fen: string }>(
    `SELECT fc.component_type, fc.received_fen
     FROM fund_components fc JOIN payments p ON p.id = fc.payment_id
     WHERE p.order_id=$1 AND p.state='PAID'`,
    [orderId],
  );
  const items = components.rows.map((row) => ({
    componentType: row.component_type as "CLEANING" | "DEPOSIT",
    amountFen: Number(row.received_fen),
  }));
  if (items.length === 0) return;
  try {
    await requestRefund({
      orderId,
      reasonCode: "PAID_AFTER_HOLD",
      items,
      purpose: "late-payment-refund",
    });
  } catch (error) {
    // 退款创建失败（如并发退款已占用）不阻断回调处理，留给任务与运营队列。
    console.error(`[${requestId ?? "no-request"}] 晚到付款退款暂未发起`, error instanceof Error ? error.message : error);
  }
}

/**
 * 处理渠道回调：验签 → 去重 → 金额/商户核对 → 推进。
 * 重复 10 次与并发查询也只产生一次入账与一次状态推进（AC-049）。
 */
export async function handlePaymentNotification(notification: PaymentNotification, opts: { requestId?: string } = {}): Promise<{
  accepted: boolean;
  duplicate: boolean;
  applied: boolean;
  reason?: string;
  /** 仅在付款晚于保留期时为 true：钱真实入账但订单已终结，会在本地发起全额退款。 */
  lateRefundRequired?: boolean;
}> {
  if (!notification.signatureValid) {
    // 不合法签名：只落最小审计，不入正常账，不推进订单（AC-050）。
    await query(
      `INSERT INTO payment_events (provider, external_event_key, signature_verified, payload_digest, processing_error, processed_at)
       VALUES ('unknown',$1,false,$2,'签名不合法或商户不符', now())
       ON CONFLICT (provider, external_event_key) DO NOTHING`,
      [`invalid:${notification.externalEventKey}:${notification.rawDigest.slice(0, 16)}`, notification.rawDigest],
    );
    await writeAudit({
      actorId: null,
      actorType: "SYSTEM",
      action: "PAYMENT_NOTIFICATION_REJECTED",
      resourceType: "payment",
      reason: "SIGNATURE_INVALID",
      requestId: opts.requestId,
    });
    return { accepted: false, duplicate: false, applied: false, reason: "INVALID_SIGNATURE" };
  }

  const dedupe = await withTransaction((client) =>
    recordPaymentEvent(client, {
      provider: "mock",
      externalEventKey: notification.externalEventKey,
      signatureVerified: true,
      payloadDigest: notification.rawDigest,
    }),
  );
  if (!dedupe) return { accepted: true, duplicate: true, applied: false, reason: "DUPLICATE" };

  if (notification.eventType === "PAYMENT_SUCCEEDED") {
    const result = await applyPaidResult({
      merchantReference: notification.merchantReference,
      providerTransactionId: notification.providerTransactionId,
      amountFen: notification.amountFen,
      currency: notification.currency,
      paidAt: notification.occurredAt,
      source: "PROVIDER_CALLBACK",
      requestId: opts.requestId,
    });
    // 晚到付款：事务提交后立即尝试全额退款；scheduled_jobs 里同一笔任务负责失败重试。
    if (result.lateRefundRequired) {
      await dispatchLatePaymentRefund(result.orderId, opts.requestId);
    }
    return { accepted: true, duplicate: false, applied: result.applied, lateRefundRequired: result.lateRefundRequired };
  }

  if (notification.eventType === "PAYMENT_CLOSED" || notification.eventType === "PAYMENT_FAILED") {
    // 旧 pending/closed 事件不能把已付款交易改回去（AC-051）。
    const updated = await query(
      `UPDATE payments SET state='CLOSED', updated_at=now()
       WHERE merchant_reference=$1 AND state IN ('CREATED','PENDING','CLOSING')`,
      [notification.merchantReference],
    );
    return { accepted: true, duplicate: false, applied: !!updated.rowCount };
  }

  if (notification.eventType === "REFUND_SUCCEEDED" && notification.refundReference) {
    const applied = await applyRefundResult({
      merchantRefundNo: notification.refundReference,
      state: "SUCCEEDED",
      providerRefundId: notification.providerTransactionId,
    });
    return { accepted: true, duplicate: false, applied };
  }

  if (notification.eventType === "REFUND_FAILED" && notification.refundReference) {
    const applied = await applyRefundResult({
      merchantRefundNo: notification.refundReference,
      state: "FAILED",
      providerRefundId: notification.providerTransactionId,
    });
    return { accepted: true, duplicate: false, applied };
  }

  return { accepted: true, duplicate: false, applied: false, reason: "UNHANDLED_EVENT" };
}

/** 主动查询渠道状态；只在可解释的边界内推进，未知一律保持原状并告警。 */
export async function syncPaymentStatus(input: {
  orderId: string;
  userId: string;
  provider?: PaymentProvider;
  requestId?: string;
}): Promise<{ payment: PaymentView | null; checked: boolean; note?: string }> {
  const provider = input.provider ?? getPaymentProvider();
  const order = await query<{ borrower_id: string; owner_id: string }>(`SELECT borrower_id, owner_id FROM orders WHERE id=$1`, [
    input.orderId,
  ]);
  const row = order.rows[0];
  if (!row || (row.borrower_id !== input.userId && row.owner_id !== input.userId)) {
    throw new AppError("RESOURCE_NOT_FOUND");
  }
  const payment = await query<Parameters<typeof toPaymentView>[0]>(
    `SELECT ${PAYMENT_COLUMNS} FROM payments WHERE order_id=$1 ORDER BY created_at DESC LIMIT 1`,
    [input.orderId],
  );
  const current = payment.rows[0];
  if (!current) return { payment: null, checked: false, note: "这笔订单还没有创建支付意图。" };
  if (current.state === "PAID") return { payment: toPaymentView(current), checked: false };

  await query(`UPDATE payments SET provider_checked_at=now() WHERE id=$1`, [current.id]);
  try {
    const result = await provider.queryPayment(current.merchant_reference);
    if (result.state === "PAID" && result.providerTransactionId && result.amountFen !== null && result.currency) {
      await applyPaidResult({
        merchantReference: current.merchant_reference,
        providerTransactionId: result.providerTransactionId,
        amountFen: result.amountFen,
        currency: result.currency,
        paidAt: result.paidAt ?? new Date(),
        source: "PROVIDER_QUERY",
        requestId: input.requestId,
      });
    } else if (result.state === "CLOSED") {
      await query(`UPDATE payments SET state='CLOSED', updated_at=now() WHERE id=$1 AND state IN ('CREATED','PENDING','CLOSING')`, [
        current.id,
      ]);
    }
    const refreshed = await query<Parameters<typeof toPaymentView>[0]>(`SELECT ${PAYMENT_COLUMNS} FROM payments WHERE id=$1`, [
      current.id,
    ]);
    return { payment: toPaymentView(refreshed.rows[0]!), checked: true };
  } catch {
    // 渠道不可用：不改变任何本地事实，只提示稍后再查。
    return { payment: toPaymentView(current), checked: false, note: "渠道暂时无法确认，订单状态未改变。" };
  }
}

/* ------------------------------ 退款 ------------------------------ */

const REFUND_COLUMNS = `id, order_id, payment_id, merchant_refund_no, provider_refund_id, total_fen, state, reason_code,
  requested_at, succeeded_at, retry_after, last_error_code, version`;

export interface RefundView {
  id: string;
  orderId: string;
  merchantRefundNo: string;
  totalFen: number;
  state: string;
  reasonCode: string;
  requestedAt: string;
  succeededAt: string | null;
  retryAfter: string | null;
  lastErrorCode: string | null;
  items: Array<{ componentType: string; amountFen: number; state: string }>;
}

export interface RefundRow {
  id: string;
  order_id: string;
  payment_id: string;
  merchant_refund_no: string;
  provider_refund_id: string | null;
  total_fen: string;
  state: string;
  reason_code: string;
  requested_at: Date;
  succeeded_at: Date | null;
  retry_after: Date | null;
  last_error_code: string | null;
  version: string;
}

async function toRefundView(client: PoolClient | null, row: RefundRow): Promise<RefundView> {
  const items = await (client ?? { query: (text: string, params: unknown[]) => query(text, params) }).query<{
    component_type: string;
    amount_fen: string;
    state: string;
  }>(
    `SELECT ri.component_type, ri.amount_fen, fa.state
     FROM refund_items ri JOIN fund_allocations fa ON fa.id = ri.allocation_id
     WHERE ri.refund_id=$1 ORDER BY ri.component_type`,
    [row.id],
  );
  return {
    id: row.id,
    orderId: row.order_id,
    merchantRefundNo: row.merchant_refund_no,
    totalFen: Number(row.total_fen),
    state: row.state,
    reasonCode: row.reason_code,
    requestedAt: new Date(row.requested_at).toISOString(),
    succeededAt: row.succeeded_at ? new Date(row.succeeded_at).toISOString() : null,
    retryAfter: row.retry_after ? new Date(row.retry_after).toISOString() : null,
    lastErrorCode: row.last_error_code,
    items: items.rows.map((item) => ({
      componentType: item.component_type,
      amountFen: Number(item.amount_fen),
      state: item.state,
    })),
  };
}

/**
 * 在**调用方的事务**里创建退款（锁组件、建分配与明细、写任务与审计）。
 * 争议达成方案时需要把“消费争议保留 + 赔付 + 退款”放进同一把资金锁，
 * 因此拆出这个内部入口给 dispute 服务复用；渠道调用仍由 caller 在事务外做。
 */
export async function createRefundInTransaction(
  client: PoolClient,
  input: {
    orderId: string;
    reasonCode: string;
    requestedBy?: string | null;
    items: Array<{ componentType: "CLEANING" | "DEPOSIT"; amountFen: number }>;
    purpose: string;
  },
): Promise<{ row: RefundRow; created: boolean }> {
  const payment = await client.query<{ id: string; state: string; amount_fen: string; merchant_reference: string; provider_transaction_id: string | null }>(
    `SELECT id, state, amount_fen, merchant_reference, provider_transaction_id
     FROM payments WHERE order_id=$1 AND state='PAID' ORDER BY paid_at DESC LIMIT 1 FOR UPDATE`,
    [input.orderId],
  );
  const paymentRow = payment.rows[0];
  if (!paymentRow) throw new AppError("ORDER_STATE_CONFLICT", { message: "这笔订单没有已确认的收款，不能退款。" });

  // 已存在同用途退款：直接返回，不新建业务号。
  const existing = await client.query<RefundRow>(
    `SELECT ${REFUND_COLUMNS} FROM refunds WHERE order_id=$1 AND reason_code=$2 AND merchant_refund_no LIKE $3 ORDER BY requested_at DESC LIMIT 1`,
    [input.orderId, input.reasonCode, `%${input.purpose}`],
  );
  if (existing.rowCount) {
    return { row: existing.rows[0]!, created: false };
  }

  const components = await client.query<{ id: string; component_type: string; received_fen: string }>(
    `SELECT id, component_type, received_fen FROM fund_components WHERE payment_id=$1 ORDER BY component_type`,
    [paymentRow.id],
  );
  const byType = new Map(components.rows.map((row) => [row.component_type, row]));
  // 争议保留占用的是押金可用余额；押金退款必须先扣掉，避免与争议重复占用同一笔钱（AC-086）。
  const disputeHeldFen = await openDisputeHeldFen(client, input.orderId);

  let total = 0;
  const allocationIds: Array<{ allocationId: string; componentType: string; amountFen: number }> = [];
  for (const item of input.items) {
    if (item.amountFen <= 0) continue;
    const component = byType.get(item.componentType);
    if (!component) throw new AppError("FUNDS_INSUFFICIENT", { message: `没有 ${item.componentType} 的实收记录` });
    const businessRef = `refund:${input.orderId}:${item.componentType}:${input.purpose}`;
    const allocation = await reserveAllocation(client, {
      componentId: component.id,
      kind: "REFUND",
      amountFen: item.amountFen,
      businessRef,
      createdBy: input.requestedBy ?? null,
      reason: input.reasonCode,
      extraHeldFen: component.component_type === "DEPOSIT" ? disputeHeldFen : 0,
    });
    allocationIds.push({ allocationId: allocation.allocationId, componentType: item.componentType, amountFen: item.amountFen });
    total += item.amountFen;
  }
  if (total === 0) throw new AppError("VALIDATION_FAILED", { message: "退款金额不能为 0。" });

  const refundId = randomUUID();
  const merchantRefundNo = `JYRF${refundId.replace(/-/g, "").slice(0, 20).toUpperCase()}_${input.purpose}`.slice(0, 64);
  const inserted = await client.query<RefundRow>(
    `INSERT INTO refunds (id, order_id, payment_id, merchant_refund_no, total_fen, state, reason_code)
     VALUES ($1,$2,$3,$4,$5,'REQUESTED',$6) RETURNING ${REFUND_COLUMNS}`,
    [refundId, input.orderId, paymentRow.id, merchantRefundNo, total, input.reasonCode],
  );
  for (const item of allocationIds) {
    await client.query(
      `INSERT INTO refund_items (refund_id, allocation_id, component_type, amount_fen) VALUES ($1,$2,$3,$4)`,
      [refundId, item.allocationId, item.componentType, item.amountFen],
    );
    await client.query(`UPDATE fund_allocations SET state='IN_FLIGHT', updated_at=now() WHERE id=$1`, [item.allocationId]);
  }
  await client.query(
    `INSERT INTO scheduled_jobs (job_key, job_type, resource_id, due_at, payload)
     VALUES ($1,'REFUND_DISPATCH',$2,now(),$3) ON CONFLICT (job_key) DO NOTHING`,
    [`refund-dispatch:${refundId}`, refundId, JSON.stringify({ refundId })],
  );
  await writeAudit(
    {
      actorId: input.requestedBy ?? null,
      actorType: input.requestedBy ? "USER" : "SYSTEM",
      action: "REFUND_REQUESTED",
      resourceType: "refund",
      resourceId: refundId,
      reason: input.reasonCode,
    },
    client,
  );
  return { row: inserted.rows[0]!, created: true };
}

/**
 * 创建退款：在同一事务里锁定各组件、创建分配与退款明细，再在事务外调用渠道。
 * businessRef 按“订单 + 组件 + 用途”唯一，重复调用返回同一笔退款（AC-060）。
 */
export async function requestRefund(input: {
  orderId: string;
  reasonCode: string;
  requestedBy?: string | null;
  items: Array<{ componentType: "CLEANING" | "DEPOSIT"; amountFen: number }>;
  /** 退款业务号后缀，用于同一订单不同用途的多次退款（如押金全退、清洗差额）。 */
  purpose: string;
  provider?: PaymentProvider;
  now?: Date;
  /** 立即调用渠道；后台任务重试时传 false 只创建。 */
  dispatch?: boolean;
}): Promise<{ refund: RefundView; created: boolean }> {
  const provider = input.provider ?? getPaymentProvider();
  const now = input.now ?? new Date();

  const created = await withTransaction((client) => createRefundInTransaction(client, input));

  if (input.dispatch === false) {
    return { refund: await toRefundView(null, created.row), created: created.created };
  }

  // 渠道调用在事务外：超时不代表失败，状态保持 PROCESSING/UNKNOWN，由任务用同一业务号重试。
  const refund = await toRefundView(null, created.row);
  try {
    const result = await provider.refund({
      merchantRefundNo: refund.merchantRefundNo,
      merchantReference: (await query<{ merchant_reference: string }>(`SELECT merchant_reference FROM payments WHERE id=$1`, [
        created.row.payment_id,
      ])).rows[0]!.merchant_reference,
      providerTransactionId: null,
      amountFen: refund.totalFen,
      reason: input.reasonCode,
    });
    await applyRefundResult({
      merchantRefundNo: refund.merchantRefundNo,
      state: result.state === "SUCCEEDED" ? "SUCCEEDED" : result.state === "FAILED" ? "FAILED" : "PROCESSING",
      providerRefundId: result.providerRefundId,
      errorCode: result.errorCode,
      retryAfterMs: result.retryAfterMs,
      now,
    });
  } catch {
    await query(
      `UPDATE refunds SET state='UNKNOWN', retry_after=now() + interval '2 minutes', last_error_code='CALL_TIMEOUT', version=version+1
       WHERE id=$1 AND state IN ('REQUESTED','PROCESSING')`,
      [refund.id],
    );
  }
  const fresh = await query<RefundRow>(`SELECT ${REFUND_COLUMNS} FROM refunds WHERE id=$1`, [refund.id]);
  return { refund: await toRefundView(null, fresh.rows[0]!), created: created.created };
}

/** 应用退款结果：状态推进 + 成功时账本冲销；失败保留分配以便同业务号重试（AC-059/062）。 */
export async function applyRefundResult(input: {
  merchantRefundNo: string;
  state: "SUCCEEDED" | "FAILED" | "PROCESSING" | "UNKNOWN";
  providerRefundId: string | null;
  errorCode?: string;
  retryAfterMs?: number;
  now?: Date;
}): Promise<boolean> {
  const now = input.now ?? new Date();
  return withTransaction(async (client) => {
    const refund = await client.query<RefundRow>(
      `SELECT ${REFUND_COLUMNS} FROM refunds WHERE merchant_refund_no=$1 FOR UPDATE`,
      [input.merchantRefundNo],
    );
    const row = refund.rows[0];
    if (!row) throw new AppError("RESOURCE_NOT_FOUND", { message: "未知的退款业务号" });
    if (row.state === "SUCCEEDED") return false;

    if (input.state === "SUCCEEDED") {
      await client.query(
        `UPDATE refunds SET state='SUCCEEDED', provider_refund_id=$2, succeeded_at=$3, last_error_code=NULL, version=version+1
         WHERE id=$1`,
        [row.id, input.providerRefundId, now.toISOString()],
      );
      const items = await client.query<{ allocation_id: string; component_type: string; amount_fen: string }>(
        `SELECT allocation_id, component_type, amount_fen FROM refund_items WHERE refund_id=$1`,
        [row.id],
      );
      for (const item of items.rows) {
        await client.query(`UPDATE fund_allocations SET state='SUCCEEDED', updated_at=now() WHERE id=$1`, [item.allocation_id]);
      }
      const legs: LedgerLeg[] = [];
      let depositFen = 0;
      let cleaningFen = 0;
      for (const item of items.rows) {
        if (item.component_type === "DEPOSIT") depositFen += Number(item.amount_fen);
        else cleaningFen += Number(item.amount_fen);
      }
      if (depositFen > 0) legs.push({ accountCode: ACCOUNTS.DEPOSIT_LIABILITY, debitFen: depositFen });
      if (cleaningFen > 0) legs.push({ accountCode: ACCOUNTS.CLEANING_LIABILITY, debitFen: cleaningFen });
      legs.push({ accountCode: ACCOUNTS.CHANNEL_RECEIVABLE, creditFen: Number(row.total_fen) });
      await postLedger(client, {
        eventType: "REFUND_SUCCEEDED",
        legs,
        paymentId: row.payment_id,
        externalReference: input.providerRefundId,
      });
      await client.query(`UPDATE scheduled_jobs SET state='DONE' WHERE job_key=$1`, [`refund-dispatch:${row.id}`]);
      // 成功即收尾：关闭“退款重试”案件，避免运营重复处理（AC-062）。
      await client.query(
        `UPDATE operational_cases SET state='RESOLVED', resolution='REFUND_RETRY_SUCCEEDED', resolved_at=$2, updated_at=$2
         WHERE resource_type='refund' AND resource_id=$1 AND state IN ('OPEN','ASSIGNED')`,
        [row.id, now.toISOString()],
      );
      await maybeCloseFinances(client, row.order_id);
      return true;
    }

    if (input.state === "FAILED" || input.state === "UNKNOWN") {
      // 失败/未知不释放分配；记录错误与重试时间，进入运营队列（AC-062）。
      // 同一退款重复失败不重复建案，避免待办被刷屏。
      await client.query(
        `UPDATE refunds SET state=$2, last_error_code=$3, retry_after=$4, version=version+1 WHERE id=$1`,
        [
          row.id,
          input.state,
          input.errorCode ?? "UNKNOWN",
          new Date(now.getTime() + (input.retryAfterMs ?? 15 * 60_000)).toISOString(),
        ],
      );
      await client.query(
        `INSERT INTO operational_cases (type, resource_type, resource_id, priority, due_at)
         SELECT 'REFUND_RETRY','refund',$1,10,$2
         WHERE NOT EXISTS (
           SELECT 1 FROM operational_cases WHERE type='REFUND_RETRY' AND resource_id=$1 AND state IN ('OPEN','ASSIGNED')
         )`,
        [row.id, new Date(now.getTime() + 24 * 3600_000).toISOString()],
      );
      return true;
    }

    await client.query(`UPDATE refunds SET state='PROCESSING', version=version+1 WHERE id=$1 AND state <> 'SUCCEEDED'`, [
      row.id,
    ]);
    return true;
  });
}

/* ------------------------------ worker 支撑（T-14） ------------------------------ */

/**
 * 超时未支付：关闭订单、释放档期保留、通知借用者（幂等；由 worker 周期调用）。
 * 晚到支付仍按 AC-054 处理：真实收款照实入账并全额退款，不恢复占用。
 */
export async function expirePaymentHolds(now: Date = new Date()): Promise<number> {
  const rows = await query<{ id: string }>(
    `SELECT id FROM orders
     WHERE state='AWAITING_PAYMENT' AND hold_expires_at IS NOT NULL AND hold_expires_at <= $1
     ORDER BY hold_expires_at LIMIT 50`,
    [now.toISOString()],
  );
  let processed = 0;
  for (const row of rows.rows) {
    const changed = await withTransaction(async (client) => {
      const locked = await client.query<{ id: string; borrower_id: string; state: string; hold_expires_at: Date | null }>(
        `SELECT id, borrower_id, state, hold_expires_at FROM orders WHERE id=$1 FOR UPDATE`,
        [row.id],
      );
      const order = locked.rows[0];
      if (!order || order.state !== "AWAITING_PAYMENT") return false;
      if (!order.hold_expires_at || new Date(order.hold_expires_at).getTime() > now.getTime()) return false;
      await client.query(
        `UPDATE orders SET state='CANCELLED', cancellation_reason='HOLD_EXPIRED', version=version+1 WHERE id=$1`,
        [order.id],
      );
      await client.query(
        `UPDATE reservations SET state='RELEASED', released_at=$2 WHERE order_id=$1 AND state IN ('HOLD','RELEASE_PENDING')`,
        [order.id, now.toISOString()],
      );
      await writeOrderEvent(client, {
        orderId: order.id,
        eventKey: `order-hold-expired:${order.id}`,
        fromState: "AWAITING_PAYMENT",
        toState: "CANCELLED",
        eventType: "ORDER_HOLD_EXPIRED",
        actorType: "SYSTEM",
        reason: "HOLD_EXPIRED",
      });
      await notify(client, {
        userId: order.borrower_id,
        eventKey: `order-hold-expired:${order.id}`,
        title: "订单已关闭（未在保留期内支付）",
        body: "24 小时保留期已结束，档期已释放。如仍需借用，可以重新申请可用日期。",
        targetPath: "/me/borrowing",
      });
      await client.query(
        `UPDATE scheduled_jobs SET state='DONE' WHERE job_key=$1 AND state IN ('PENDING','RUNNING')`,
        [`order-hold-expiry:${order.id}`],
      );
      await writeAudit(
        {
          actorId: null,
          actorType: "SYSTEM",
          action: "ORDER_HOLD_EXPIRED",
          resourceType: "order",
          resourceId: order.id,
        },
        client,
      );
      return true;
    });
    if (changed) processed += 1;
  }
  return processed;
}

/**
 * 按退款单重派渠道（worker 与后台重试共用语义）：沿用同一业务号，不新建退款、不释放分配。
 * 渠道超时不代表失败：置 UNKNOWN 并设置重试窗口，由任务继续重试（AC-060/108）。
 */
export async function redispatchRefund(refundId: string, opts: { now?: Date } = {}): Promise<void> {
  const now = opts.now ?? new Date();
  const provider = getPaymentProvider();
  const result = await query<{
    merchant_refund_no: string;
    merchant_reference: string;
    provider_refund_id: string | null;
    total_fen: string;
    reason_code: string;
    state: string;
  }>(
    `SELECT r.merchant_refund_no, r.provider_refund_id, r.total_fen, r.reason_code, r.state, p.merchant_reference
     FROM refunds r JOIN payments p ON p.id=r.payment_id WHERE r.id=$1`,
    [refundId],
  );
  const refund = result.rows[0];
  if (!refund || refund.state === "SUCCEEDED") return;
  try {
    const channel = await provider.refund({
      merchantRefundNo: refund.merchant_refund_no,
      merchantReference: refund.merchant_reference,
      providerTransactionId: refund.provider_refund_id,
      amountFen: Number(refund.total_fen),
      reason: refund.reason_code,
    });
    await applyRefundResult({
      merchantRefundNo: refund.merchant_refund_no,
      state: channel.state === "SUCCEEDED" ? "SUCCEEDED" : channel.state === "FAILED" ? "FAILED" : "PROCESSING",
      providerRefundId: channel.providerRefundId,
      errorCode: channel.errorCode,
      retryAfterMs: channel.retryAfterMs,
      now,
    });
  } catch {
    await query(
      `UPDATE refunds SET state='UNKNOWN', retry_after=$2, last_error_code='CALL_TIMEOUT', version=version+1
       WHERE id=$1 AND state IN ('REQUESTED','PROCESSING')`,
      [refundId, new Date(now.getTime() + 120_000).toISOString()],
    );
  }
}

/** 订单维度退款兜底：重派该单所有未成功的退款，返回仍有未结退款的数量。 */
export async function redispatchOpenRefundsForOrder(orderId: string, opts: { now?: Date } = {}): Promise<{ open: number }> {
  const now = opts.now ?? new Date();
  const rows = await query<{ id: string }>(
    `SELECT id FROM refunds WHERE order_id=$1 AND state IN ('REQUESTED','PROCESSING','UNKNOWN','FAILED') ORDER BY requested_at`,
    [orderId],
  );
  for (const row of rows.rows) {
    await redispatchRefund(row.id, { now }).catch(() => undefined);
  }
  const after = await query<{ n: string }>(
    `SELECT count(*)::text AS n FROM refunds WHERE order_id=$1 AND state IN ('REQUESTED','PROCESSING','UNKNOWN','FAILED')`,
    [orderId],
  );
  return { open: Number(after.rows[0]?.n ?? 0) };
}

/**
 * 资金结清判断：无未结束支付、无进行中/未知退款、无可用余额、无未决争议时写 financially_closed_at。
 * 履约状态独立，不代表订单 COMPLETED。
 */
export async function maybeCloseFinances(client: PoolClient, orderId: string): Promise<boolean> {
  const order = await client.query<{ financially_closed_at: Date | null }>(
    `SELECT financially_closed_at FROM orders WHERE id=$1 FOR UPDATE`,
    [orderId],
  );
  if (!order.rowCount || order.rows[0]!.financially_closed_at) return false;

  const openPayments = await client.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM payments WHERE order_id=$1 AND state IN ('CREATED','PENDING','CLOSING')`,
    [orderId],
  );
  const openRefunds = await client.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM refunds WHERE order_id=$1 AND state IN ('REQUESTED','PROCESSING','UNKNOWN')`,
    [orderId],
  );
  const openAllocations = await client.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM fund_allocations fa
     JOIN fund_components fc ON fc.id=fa.component_id
     JOIN payments p ON p.id=fc.payment_id
     WHERE p.order_id=$1 AND fa.state IN ('RESERVED','IN_FLIGHT')`,
    [orderId],
  );
  // 只有“仍占用押金”的争议才算未决。双方达成方案后保留清零，剩余义务由退款/赔付分配跟踪。
  const openDisputes = await client.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM disputes
     WHERE order_id=$1 AND state IN ('OPEN','NEGOTIATING','AGREED','REFUNDING','EXTERNAL_HOLD')
       AND reserved_deposit_fen > 0`,
    [orderId],
  );
  // 还有未分配出去的实收余额（例如清洗费尚未结算）时，资金不算结清。
  const openBalance = await client.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM fund_components fc
     JOIN payments p ON p.id = fc.payment_id
     WHERE p.order_id=$1 AND fc.received_fen > COALESCE((
       SELECT sum(fa.amount_fen) FROM fund_allocations fa
       WHERE fa.component_id = fc.id AND fa.state IN ('RESERVED','IN_FLIGHT','SUCCEEDED')
     ), 0)`,
    [orderId],
  );
  if (
    Number(openPayments.rows[0]!.n) === 0 &&
    Number(openRefunds.rows[0]!.n) === 0 &&
    Number(openAllocations.rows[0]!.n) === 0 &&
    Number(openDisputes.rows[0]!.n) === 0 &&
    Number(openBalance.rows[0]!.n) === 0
  ) {
    await client.query(`UPDATE orders SET financially_closed_at=$2 WHERE id=$1`, [orderId, new Date().toISOString()]);
    return true;
  }
  return false;
}

/* ------------------------------ 查询 ------------------------------ */

export async function getOrderPayments(orderId: string, userId: string) {
  const order = await query<{ borrower_id: string; owner_id: string }>(`SELECT borrower_id, owner_id FROM orders WHERE id=$1`, [orderId]);
  const row = order.rows[0];
  if (!row || (row.borrower_id !== userId && row.owner_id !== userId)) throw new AppError("RESOURCE_NOT_FOUND");
  const payments = await query<Parameters<typeof toPaymentView>[0]>(
    `SELECT ${PAYMENT_COLUMNS} FROM payments WHERE order_id=$1 ORDER BY created_at DESC`,
    [orderId],
  );
  const refunds = await query<RefundRow>(`SELECT ${REFUND_COLUMNS} FROM refunds WHERE order_id=$1 ORDER BY requested_at DESC`, [
    orderId,
  ]);
  const components = await query<{ component_type: string; received_fen: string; allocated: string }>(
    `SELECT fc.component_type, fc.received_fen,
            COALESCE((SELECT sum(amount_fen) FROM fund_allocations fa WHERE fa.component_id=fc.id AND fa.state IN ('RESERVED','IN_FLIGHT','SUCCEEDED')),0)::text AS allocated
     FROM fund_components fc JOIN payments p ON p.id=fc.payment_id WHERE p.order_id=$1`,
    [orderId],
  );
  return {
    payments: payments.rows.map(toPaymentView),
    refunds: await Promise.all(refunds.rows.map((row) => toRefundView(null, row))),
    components: components.rows.map((row) => ({
      componentType: row.component_type,
      receivedFen: Number(row.received_fen),
      allocatedFen: Number(row.allocated),
      availableFen: Number(row.received_fen) - Number(row.allocated),
    })),
  };
}

/** 零元订单确认：不产生任何渠道交易，直接确认并保持占用（AC-058）。 */
export async function confirmZeroAmountOrder(input: {
  orderId: string;
  borrowerId: string;
  expectedVersion: number;
  acceptedPolicyVersion: string;
  now?: Date;
  requestId?: string;
}) {
  const now = input.now ?? new Date();
  return withTransaction(async (client) => {
    const order = await client.query<{
      id: string;
      borrower_id: string;
      owner_id: string;
      state: string;
      version: string;
      hold_expires_at: Date | null;
      quote_snapshot_json: { totalFen: number };
    }>(
      `SELECT id, borrower_id, owner_id, state, version, hold_expires_at, quote_snapshot_json
       FROM orders WHERE id=$1 FOR UPDATE`,
      [input.orderId],
    );
    const row = order.rows[0];
    if (!row || row.borrower_id !== input.borrowerId) throw new AppError("RESOURCE_NOT_FOUND");
    if (Number(row.version) !== input.expectedVersion) throw new AppError("VERSION_CONFLICT");
    if (row.state !== "AWAITING_PAYMENT") throw new AppError("ORDER_STATE_CONFLICT", { message: "当前订单不在待确认状态。" });
    if (Number(row.quote_snapshot_json.totalFen) !== 0) {
      throw new AppError("ORDER_STATE_CONFLICT", { message: "这笔订单需要支付，不能使用零元确认。" });
    }
    if (!row.hold_expires_at || new Date(row.hold_expires_at).getTime() <= now.getTime()) {
      throw new AppError("HOLD_EXPIRED");
    }
    await client.query(`UPDATE orders SET state='CONFIRMED', version=version+1 WHERE id=$1`, [row.id]);
    await client.query(`UPDATE reservations SET state='CONFIRMED', expires_at=NULL WHERE order_id=$1 AND state='HOLD'`, [row.id]);
    // 零元确认同样不改变物态：占用已在 reservations 中，发出时再流转。
    await writeOrderEvent(client, {
      orderId: row.id,
      eventKey: `order-confirmed-zero:${row.id}`,
      fromState: "AWAITING_PAYMENT",
      toState: "CONFIRMED",
      eventType: "ORDER_CONFIRMED_ZERO_AMOUNT",
      actorType: "USER",
      actorId: input.borrowerId,
    });
    await notify(client, {
      userId: row.owner_id,
      eventKey: `order-confirmed-zero-owner:${row.id}`,
      title: "借用者已确认这笔零元订单",
      body: "请按计划日期前发出礼服，并在发出后填写物流或交付信息。",
      targetPath: "/me/lending",
    });
    await client.query(`UPDATE scheduled_jobs SET state='DONE' WHERE job_key=$1`, [`order-hold-expiry:${row.id}`]);
    return { state: "CONFIRMED" };
  });
}

/** 已付未发出时任一方取消：清洗 + 押金全退，无取消费（AC-056）。 */
export async function cancelConfirmedBeforeDispatch(input: {
  orderId: string;
  actorId: string;
  expectedVersion: number;
  reasonCode: string;
  requestId?: string;
  provider?: PaymentProvider;
}) {
  const lock = await withTransaction(async (client) => {
    const order = await client.query<{
      id: string;
      borrower_id: string;
      owner_id: string;
      state: string;
      version: string;
      quote_snapshot_json: { cleaningCapFen: number; depositFen: number };
    }>(
      `SELECT id, borrower_id, owner_id, state, version, quote_snapshot_json FROM orders WHERE id=$1 FOR UPDATE`,
      [input.orderId],
    );
    const row = order.rows[0];
    if (!row || (row.borrower_id !== input.actorId && row.owner_id !== input.actorId)) throw new AppError("RESOURCE_NOT_FOUND");
    if (Number(row.version) !== input.expectedVersion) throw new AppError("VERSION_CONFLICT");
    if (row.state !== "CONFIRMED") {
      throw new AppError("ORDER_STATE_CONFLICT", {
        message: row.state === "OUTBOUND" || row.state === "IN_USE" ? "礼服已发出，不能直接取消，请使用提前归还或问题流程。" : "当前订单不能按此方式取消。",
      });
    }
    await client.query(`UPDATE orders SET state='CANCELLED', cancellation_reason=$2, version=version+1 WHERE id=$1`, [
      row.id,
      input.reasonCode,
    ]);
    await client.query(`UPDATE reservations SET state='RELEASED', released_at=now() WHERE order_id=$1 AND state IN ('HOLD','CONFIRMED')`, [
      row.id,
    ]);
    // 取消后物态无需回退：确认时没有把它改成流转中。
    await writeOrderEvent(client, {
      orderId: row.id,
      eventKey: `order-cancelled-refund:${row.id}:${row.version}`,
      fromState: "CONFIRMED",
      toState: "CANCELLED",
      eventType: "ORDER_CANCELLED_BEFORE_DISPATCH",
      actorType: "USER",
      actorId: input.actorId,
      reason: input.reasonCode,
    });
    return { order: row, snapshot: row.quote_snapshot_json };
  });

  const items: Array<{ componentType: "CLEANING" | "DEPOSIT"; amountFen: number }> = [];
  if (Number(lock.snapshot.depositFen) > 0) items.push({ componentType: "DEPOSIT", amountFen: Number(lock.snapshot.depositFen) });
  if (Number(lock.snapshot.cleaningCapFen) > 0) items.push({ componentType: "CLEANING", amountFen: Number(lock.snapshot.cleaningCapFen) });

  let refund: RefundView | null = null;
  if (items.length > 0) {
    const result = await requestRefund({
      orderId: input.orderId,
      reasonCode: "CANCEL_BEFORE_DISPATCH",
      requestedBy: input.actorId,
      items,
      purpose: "cancel-before-dispatch",
      provider: input.provider,
    });
    refund = result.refund;
    await notifyMany(lock.order.borrower_id, lock.order.owner_id, input.orderId, "订单已取消，退款处理中");
  }
  return { state: "CANCELLED", refund };
}

async function notifyMany(borrowerId: string, ownerId: string, orderId: string, title: string): Promise<void> {
  await withTransaction(async (client) => {
    for (const [userId, suffix] of [
      [borrowerId, "borrower"],
      [ownerId, "owner"],
    ] as const) {
      await notify(client, {
        userId,
        eventKey: `order-cancel-refund-${suffix}:${orderId}`,
        title,
        body: "清洗费与押金会原路退回；到账前会显示处理中，不代表已到账。",
        targetPath: userId === borrowerId ? "/me/borrowing" : "/me/lending",
      });
    }
  });
}

/** 清洗结算：审核通过后从清洗组件分配给出借者，资格不足时 BLOCKED（AC-065）。 */
export async function settleCleaning(input: {
  orderId: string;
  beneficiaryUserId: string;
  amountFen: number;
  eligibility: { channelVerified: boolean; nameMatched: boolean; note?: string };
  createdBy?: string | null;
  now?: Date;
}): Promise<{ settlementId: string; state: string }> {
  return withTransaction(async (client) => {
    const payment = await client.query<{ id: string }>(
      `SELECT id FROM payments WHERE order_id=$1 AND state='PAID' ORDER BY paid_at DESC LIMIT 1`,
      [input.orderId],
    );
    if (!payment.rowCount) throw new AppError("ORDER_STATE_CONFLICT", { message: "这笔订单没有实收，无法结算。" });
    const component = await client.query<{ id: string }>(
      `SELECT id FROM fund_components WHERE payment_id=$1 AND component_type='CLEANING'`,
      [payment.rows[0]!.id],
    );
    if (!component.rowCount) throw new AppError("FUNDS_INSUFFICIENT", { message: "这笔订单没有清洗费实收。" });

    const eligible = input.eligibility.channelVerified && input.eligibility.nameMatched;
    const allocation = eligible
      ? await reserveAllocation(client, {
          componentId: component.rows[0]!.id,
          kind: "CLEANING_SETTLEMENT",
          amountFen: input.amountFen,
          businessRef: `settlement:${input.orderId}:cleaning`,
          createdBy: input.createdBy ?? null,
        })
      : null;

    const inserted = await client.query<{ id: string }>(
      `INSERT INTO settlements (order_id, beneficiary_user_id, amount_fen, type, state, eligibility_snapshot)
       VALUES ($1,$2,$3,'CLEANING',$4,$5) RETURNING id`,
      [
        input.orderId,
        input.beneficiaryUserId,
        input.amountFen,
        eligible ? "PENDING" : "BLOCKED",
        JSON.stringify({ ...input.eligibility, checkedAt: (input.now ?? new Date()).toISOString() }),
      ],
    );
    const settlementId = inserted.rows[0]!.id;
    if (allocation) {
      // 结算分配与退款一样占用余额；成功前不冲账（AC-059 的同类处理）。
      await client.query(`UPDATE fund_allocations SET state='IN_FLIGHT', updated_at=now() WHERE id=$1`, [allocation.allocationId]);
      await client.query(`UPDATE settlements SET state='PROCESSING', provider_reference=$2 WHERE id=$1`, [
        settlementId,
        `alloc:${allocation.allocationId}`,
      ]);
      // 转应付：从待处理清洗款转为应付出借者。
      await postLedger(client, {
        eventType: "CLEANING_SETTLEMENT_APPROVED",
        legs: [
          { accountCode: ACCOUNTS.CLEANING_LIABILITY, debitFen: input.amountFen },
          { accountCode: ACCOUNTS.CLEANING_PAYABLE, creditFen: input.amountFen },
        ],
        paymentId: payment.rows[0]!.id,
        allocationId: allocation.allocationId,
      });
    } else {
      await client.query(
        `INSERT INTO operational_cases (type, resource_type, resource_id, priority)
         VALUES ('SETTLEMENT_BLOCKED','settlement',$1,20)`,
        [settlementId],
      );
    }
    await writeAudit(
      {
        actorId: input.createdBy ?? null,
        actorType: input.createdBy ? "STAFF" : "SYSTEM",
        action: "CLEANING_SETTLEMENT_CREATED",
        resourceType: "settlement",
        resourceId: settlementId,
        reason: eligible ? "ELIGIBLE" : "BLOCKED_ELIGIBILITY",
      },
      client,
    );
    return { settlementId, state: eligible ? "PROCESSING" : "BLOCKED" };
  });
}
