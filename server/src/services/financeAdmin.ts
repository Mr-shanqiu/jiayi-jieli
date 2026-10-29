import { query, withTransaction } from "../db/client.ts";
import { AppError } from "../http/errors.ts";
import { writeAudit } from "./audit.ts";
import { applyRefundResult } from "./funds.ts";
import { getPaymentProvider } from "../providers/payment.ts";
import { getConfig } from "../config.ts";
import { parseDateOnly, isoDate } from "../util/time.ts";

/**
 * 财务运营队列（T-13）：退款重试、结算重试 / 资格人工核验、对账（差异不自动忽略）。
 *
 * 约定：
 * - 重试永远复用同一业务单号，不新建资金分配（AC-060/062）。
 * - 不提供任何“直接改金额/直接置成功”的接口；修正只能追加可核验事件（AC-063）。
 * - 结算阻断未解决时重试返回 409；不虚构已结算（AC-065）。
 */

/* ------------------------------ 退款队列 ------------------------------ */

export interface AdminRefundRow {
  id: string;
  orderId: string;
  orderNo: string;
  merchantRefundNo: string;
  state: string;
  totalFen: number;
  reasonCode: string;
  requestedAt: string;
  retryAfter: string | null;
  lastErrorCode: string | null;
  ageHours: number;
  highPriority: boolean;
}

export async function listAdminRefunds(input: { state?: string; limit?: number } = {}): Promise<AdminRefundRow[]> {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
  const params: unknown[] = [];
  let where = "";
  if (input.state) {
    params.push(input.state);
    where = `WHERE r.state=$1`;
  }
  const result = await query<any>(
    `SELECT r.id, r.order_id, r.merchant_refund_no, r.state, r.total_fen, r.reason_code,
            r.requested_at, r.retry_after, r.last_error_code, o.order_no
     FROM refunds r JOIN orders o ON o.id=r.order_id
     ${where} ORDER BY r.requested_at DESC LIMIT ${limit}`,
    params,
  );
  const now = Date.now();
  return result.rows.map((row) => {
    const ageHours = (now - new Date(row.requested_at).getTime()) / 3_600_000;
    return {
      id: row.id,
      orderId: row.order_id,
      orderNo: row.order_no,
      merchantRefundNo: row.merchant_refund_no,
      state: row.state,
      totalFen: Number(row.total_fen),
      reasonCode: row.reason_code,
      requestedAt: new Date(row.requested_at).toISOString(),
      retryAfter: row.retry_after ? new Date(row.retry_after).toISOString() : null,
      lastErrorCode: row.last_error_code,
      ageHours: Math.round(ageHours * 10) / 10,
      highPriority: ageHours > 24 || row.state === "FAILED",
    };
  });
}

/**
 * FINANCE 重试退款：同一业务单号调用渠道，再走与正常链路相同的 applyRefundResult。
 * 不释放分配、不新建退款；成功时由资金内核统一收尾并关闭案件。
 */
export async function retryRefund(input: { refundId: string; actorId: string; reason: string; now?: Date }) {
  const now = input.now ?? new Date();
  const refundResult = await query<any>(
    `SELECT r.*, p.merchant_reference FROM refunds r JOIN payments p ON p.id=r.payment_id WHERE r.id=$1`,
    [input.refundId],
  );
  const refund = refundResult.rows[0];
  if (!refund) throw new AppError("RESOURCE_NOT_FOUND");
  if (refund.state === "SUCCEEDED") {
    throw new AppError("ORDER_STATE_CONFLICT", { message: "退款已成功，不能重复重试。" });
  }
  const provider = getPaymentProvider();
  let result;
  try {
    result = await provider.refund({
      merchantRefundNo: refund.merchant_refund_no,
      merchantReference: refund.merchant_reference,
      providerTransactionId: refund.provider_refund_id,
      amountFen: Number(refund.total_fen),
      reason: refund.reason_code,
    });
  } catch {
    throw new AppError("PROVIDER_UNAVAILABLE", { message: "渠道暂不可用，稍后再试；重试不会创建新的业务单号。", retryable: true });
  }
  await applyRefundResult({
    merchantRefundNo: refund.merchant_refund_no,
    state: result.state === "SUCCEEDED" ? "SUCCEEDED" : result.state === "FAILED" ? "FAILED" : "PROCESSING",
    providerRefundId: result.providerRefundId,
    errorCode: result.errorCode,
    retryAfterMs: result.retryAfterMs,
    now,
  });
  await writeAudit({
    actorId: input.actorId,
    actorType: "STAFF",
    action: "ADMIN_REFUND_RETRY",
    resourceType: "refund",
    resourceId: input.refundId,
    reason: input.reason,
  });
  const fresh = await query<any>(`SELECT state, total_fen, retry_after, last_error_code FROM refunds WHERE id=$1`, [
    input.refundId,
  ]);
  return {
    refundId: input.refundId,
    merchantRefundNo: refund.merchant_refund_no,
    state: fresh.rows[0]!.state,
    retryAfter: fresh.rows[0]!.retry_after ? new Date(fresh.rows[0]!.retry_after).toISOString() : null,
    lastErrorCode: fresh.rows[0]!.last_error_code,
  };
}

/* ------------------------------ 结算队列 ------------------------------ */

export interface AdminSettlementRow {
  id: string;
  orderId: string;
  orderNo: string;
  type: string;
  state: string;
  amountFen: number;
  eligibility: Record<string, unknown>;
  blockers: string[];
  createdAt: string;
}

function settlementBlockers(snapshot: Record<string, unknown> | null): string[] {
  const blockers: string[] = [];
  const s = snapshot ?? {};
  if (s.channelVerified !== true) blockers.push("收款人渠道资格未认证");
  if (s.nameMatched !== true) blockers.push("收款人姓名与渠道记录不一致");
  return blockers;
}

function toSettlementRow(row: any): AdminSettlementRow {
  const snapshot = (row.eligibility_snapshot ?? {}) as Record<string, unknown>;
  return {
    id: row.id,
    orderId: row.order_id,
    orderNo: row.order_no,
    type: row.type,
    state: row.state,
    amountFen: Number(row.amount_fen),
    eligibility: snapshot,
    blockers: row.state === "BLOCKED" ? settlementBlockers(snapshot) : [],
    createdAt: new Date(row.created_at).toISOString(),
  };
}

export async function listAdminSettlements(input: { state?: string; limit?: number } = {}): Promise<AdminSettlementRow[]> {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
  const params: unknown[] = [];
  let where = "";
  if (input.state) {
    params.push(input.state);
    where = `WHERE s.state=$1`;
  }
  const result = await query<any>(
    `SELECT s.*, o.order_no FROM settlements s JOIN orders o ON o.id=s.order_id
     ${where} ORDER BY s.created_at DESC LIMIT ${limit}`,
    params,
  );
  return result.rows.map(toSettlementRow);
}

/** 重试：阻断未解决返回 409；其余状态用同一结算单入队，不虚构成功。 */
export async function retrySettlement(input: { settlementId: string; actorId: string; reason: string; now?: Date }) {
  const now = input.now ?? new Date();
  const result = await query<any>(`SELECT s.*, o.order_no FROM settlements s JOIN orders o ON o.id=s.order_id WHERE s.id=$1`, [
    input.settlementId,
  ]);
  const settlement = result.rows[0];
  if (!settlement) throw new AppError("RESOURCE_NOT_FOUND");
  if (settlement.state === "SUCCEEDED") {
    throw new AppError("ORDER_STATE_CONFLICT", { message: "该结算已完成，不能重复结算。" });
  }
  if (settlement.state === "BLOCKED") {
    const blockers = settlementBlockers(settlement.eligibility_snapshot);
    throw new AppError("ORDER_STATE_CONFLICT", {
      message: `阻断未解决，不能重试：${blockers.join("；") || "资格未核验"}。请先完成收款人资格人工核验。`,
    });
  }
  await query(
    `INSERT INTO scheduled_jobs (job_key, job_type, resource_id, due_at, payload)
     VALUES ($1,'SETTLEMENT_DISPATCH',$2,$3,$4)
     ON CONFLICT (job_key) DO UPDATE SET state='PENDING', due_at=excluded.due_at, last_error=NULL`,
    [`settlement-dispatch:${input.settlementId}`, input.settlementId, now.toISOString(), JSON.stringify({ settlementId: input.settlementId })],
  );
  await writeAudit({
    actorId: input.actorId,
    actorType: "STAFF",
    action: "ADMIN_SETTLEMENT_RETRY",
    resourceType: "settlement",
    resourceId: input.settlementId,
    reason: input.reason,
  });
  return { settlementId: input.settlementId, state: settlement.state, queued: true };
}

/**
 * 收款人资格人工核验（FINANCE）：核验通过的结算进入 PROCESSING 并等待渠道派遣；
 * 未通过仍保持 BLOCKED。绝不直接写 SUCCEEDED。
 */
export async function confirmSettlementEligibility(input: {
  settlementId: string;
  actorId: string;
  channelVerified: boolean;
  nameMatched: boolean;
  note: string;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  return withTransaction(async (client) => {
    const result = await client.query<any>(`SELECT * FROM settlements WHERE id=$1 FOR UPDATE`, [input.settlementId]);
    const settlement = result.rows[0];
    if (!settlement) throw new AppError("RESOURCE_NOT_FOUND");
    if (settlement.state === "SUCCEEDED") throw new AppError("ORDER_STATE_CONFLICT", { message: "该结算已完成。" });
    const snapshot = {
      ...(settlement.eligibility_snapshot ?? {}),
      channelVerified: input.channelVerified,
      nameMatched: input.nameMatched,
      note: input.note,
      confirmedBy: input.actorId,
      confirmedAt: now.toISOString(),
    };
    if (input.channelVerified && input.nameMatched) {
      await client.query(
        `UPDATE settlements SET state='PROCESSING', eligibility_snapshot=$2 WHERE id=$1 AND state IN ('BLOCKED','PENDING','FAILED')`,
        [input.settlementId, JSON.stringify(snapshot)],
      );
      await client.query(
        `INSERT INTO scheduled_jobs (job_key, job_type, resource_id, due_at, payload)
         VALUES ($1,'SETTLEMENT_DISPATCH',$2,$3,$4)
         ON CONFLICT (job_key) DO UPDATE SET state='PENDING', due_at=excluded.due_at`,
        [`settlement-dispatch:${input.settlementId}`, input.settlementId, now.toISOString(), JSON.stringify({ settlementId: input.settlementId })],
      );
      // 资格解决后，关闭对应阻断案件。
      await client.query(
        `UPDATE operational_cases SET state='RESOLVED', resolution=$2, resolved_at=$3, updated_at=$3
         WHERE state IN ('OPEN','ASSIGNED') AND (
           (resource_type='settlement' AND resource_id=$1) OR
           (resource_type='fund_allocation' AND resource_id IN (
              SELECT fa.id FROM fund_allocations fa WHERE fa.kind='COMPENSATION' AND EXISTS (
                SELECT 1 FROM fund_components fc JOIN payments p ON p.id=fc.payment_id
                WHERE fc.id=fa.component_id AND p.order_id=$4
              )))
         )`,
        [input.settlementId, `ELIGIBILITY_CONFIRMED：${input.note}`, now.toISOString(), settlement.order_id],
      );
      await writeAudit(
        {
          actorId: input.actorId,
          actorType: "STAFF",
          action: "ADMIN_SETTLEMENT_ELIGIBILITY_CONFIRMED",
          resourceType: "settlement",
          resourceId: input.settlementId,
          reason: input.note,
        },
        client,
      );
      return { state: "PROCESSING" as const, blockers: [] as string[] };
    }
    await client.query(`UPDATE settlements SET eligibility_snapshot=$2 WHERE id=$1`, [
      input.settlementId,
      JSON.stringify(snapshot),
    ]);
    await writeAudit(
      {
        actorId: input.actorId,
        actorType: "STAFF",
        action: "ADMIN_SETTLEMENT_ELIGIBILITY_REJECTED",
        resourceType: "settlement",
        resourceId: input.settlementId,
        reason: input.note,
      },
      client,
    );
    return { state: settlement.state as string, blockers: settlementBlockers(snapshot) };
  });
}

/** 从案件反查关联结算（用于“资格核验”一键处理）。 */
export async function findSettlementForCase(input: { resourceType: string | null; resourceId: string | null }) {
  if (!input.resourceId) return null;
  if (input.resourceType === "settlement") {
    const result = await query<any>(`SELECT s.*, o.order_no FROM settlements s JOIN orders o ON o.id=s.order_id WHERE s.id=$1`, [
      input.resourceId,
    ]);
    return result.rows[0] ? toSettlementRow(result.rows[0]) : null;
  }
  if (input.resourceType === "fund_allocation") {
    const result = await query<any>(
      `SELECT s.*, o.order_no FROM fund_allocations fa
       JOIN fund_components fc ON fc.id=fa.component_id
       JOIN payments p ON p.id=fc.payment_id
       JOIN orders o ON o.id=p.order_id
       JOIN settlements s ON s.order_id=o.id AND s.state IN ('BLOCKED','FAILED')
       WHERE fa.id=$1 ORDER BY s.created_at DESC LIMIT 1`,
      [input.resourceId],
    );
    return result.rows[0] ? toSettlementRow(result.rows[0]) : null;
  }
  return null;
}

/* ------------------------------ 对账 ------------------------------ */

export interface ReconciliationView {
  id: string;
  provider: string;
  businessDate: string;
  runVersion: number;
  state: string;
  totals: Record<string, unknown>;
  createdAt: string;
  openItems: number;
}

async function toReconciliationView(row: any, openItems: number): Promise<ReconciliationView> {
  return {
    id: row.id,
    provider: row.provider,
    businessDate: businessDateString(row.business_date),
    runVersion: row.run_version,
    state: row.state,
    totals: row.totals_json ?? {},
    createdAt: new Date(row.created_at).toISOString(),
    openItems,
  };
}

function businessDayRange(businessDate: string): { start: Date; end: Date } {
  // 业务日按 Asia/Shanghai（UTC+8）切分：当天 00:00+08 = 前一日 16:00Z。
  const start = new Date(parseDateOnly(businessDate).getTime() - 8 * 3_600_000);
  return { start, end: new Date(start.getTime() + 24 * 3_600_000) };
}

/**
 * reconciliations.business_date 是 DATE 列；pg 返回本地时区的 Date。
 * 统一按 Asia/Shanghai 取日期字符串，避免 UTC 偏移导致“差一天”。
 */
function businessDateString(value: Date | string): string {
  return value instanceof Date ? isoDate(value) : String(value).slice(0, 10);
}

export async function runReconciliation(input: {
  actorId: string;
  provider: string;
  businessDate: string;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.businessDate)) {
    throw new AppError("VALIDATION_FAILED", { fieldErrors: { businessDate: "日期格式应为 YYYY-MM-DD。" } });
  }
  const existing = await query<any>(
    `SELECT * FROM reconciliations WHERE provider=$1 AND business_date=$2 AND state='RUNNING'
     ORDER BY run_version DESC LIMIT 1`,
    [input.provider, input.businessDate],
  );
  if (existing.rows[0]) {
    // 同一批次仍在执行中：幂等返回，不再重复入队。
    const open = await query<{ count: string }>(
      `SELECT count(*) FROM reconciliation_items WHERE reconciliation_id=$1 AND state='OPEN'`,
      [existing.rows[0].id],
    );
    return { existing: true, reconciliation: await toReconciliationView(existing.rows[0], Number(open.rows[0]!.count)) };
  }
  const versionRow = await query<{ next: string }>(
    `SELECT COALESCE(MAX(run_version),0)+1 AS next FROM reconciliations WHERE provider=$1 AND business_date=$2`,
    [input.provider, input.businessDate],
  );
  const runVersion = Number(versionRow.rows[0]!.next);
  const inserted = await query<any>(
    `INSERT INTO reconciliations (provider, business_date, run_version, state, checked_by)
     VALUES ($1,$2,$3,'RUNNING',$4) RETURNING *`,
    [input.provider, input.businessDate, runVersion, input.actorId],
  );
  const reconId = inserted.rows[0]!.id;
  await query(
    `INSERT INTO scheduled_jobs (job_key, job_type, resource_id, due_at, payload)
     VALUES ($1,'RECONCILIATION_RUN',$2,$3,$4) ON CONFLICT (job_key) DO NOTHING`,
    [`reconciliation:${input.provider}:${input.businessDate}:${runVersion}`, reconId, now.toISOString(), JSON.stringify({ reconciliationId: reconId })],
  );
  await writeAudit({
    actorId: input.actorId,
    actorType: "STAFF",
    action: "RECONCILIATION_RUN_REQUESTED",
    resourceType: "reconciliation",
    resourceId: reconId,
    reason: `${input.provider}:${input.businessDate}:v${runVersion}`,
  });
  // 任务轮询器（T-14）接管前：mock 渠道在非 production 下同步执行，便于运营当场查看差异。
  if (getPaymentProvider().isMock && !getConfig().isProduction) {
    await executeReconciliation(reconId, { now });
  }
  const fresh = await query<any>(`SELECT * FROM reconciliations WHERE id=$1`, [reconId]);
  const open = await query<{ count: string }>(
    `SELECT count(*) FROM reconciliation_items WHERE reconciliation_id=$1 AND state='OPEN'`,
    [reconId],
  );
  return { existing: false, reconciliation: await toReconciliationView(fresh.rows[0], Number(open.rows[0]!.count)) };
}

interface DiffItem {
  entityType: string;
  entityId: string | null;
  discrepancyCode: string;
  expectedFen: number | null;
  actualFen: number | null;
}

/** 执行对账：以渠道查询结果为准绳，差异全部落库，不做“自动忽略”。 */
export async function executeReconciliation(reconciliationId: string, opts: { now?: Date } = {}) {
  const now = opts.now ?? new Date();
  return withTransaction(async (client) => {
    const result = await client.query<any>(`SELECT * FROM reconciliations WHERE id=$1 FOR UPDATE`, [reconciliationId]);
    const recon = result.rows[0];
    if (!recon) throw new AppError("RESOURCE_NOT_FOUND");
    if (recon.state !== "RUNNING") return { state: recon.state, skipped: true };
    const { start, end } = businessDayRange(businessDateString(recon.business_date));
    const provider = getPaymentProvider();
    const diffs: DiffItem[] = [];
    let paymentCount = 0;
    let refundCount = 0;

    const payments = await client.query<any>(
      `SELECT id, state, amount_fen, merchant_reference FROM payments WHERE paid_at >= $1 AND paid_at < $2`,
      [start.toISOString(), end.toISOString()],
    );
    for (const payment of payments.rows) {
      paymentCount += 1;
      const channel = await provider.queryPayment(payment.merchant_reference);
      const localPaid = payment.state === "PAID";
      const channelPaid = channel.state === "PAID";
      if (localPaid && !channelPaid) {
        diffs.push({
          entityType: "payment",
          entityId: payment.id,
          discrepancyCode: "CHANNEL_MISSING_PAYMENT",
          expectedFen: Number(payment.amount_fen),
          actualFen: null,
        });
      } else if (!localPaid && channelPaid) {
        diffs.push({
          entityType: "payment",
          entityId: payment.id,
          discrepancyCode: "CHANNEL_EXTRA_PAYMENT",
          expectedFen: null,
          actualFen: channel.amountFen ?? null,
        });
      } else if (localPaid && channelPaid && channel.amountFen !== null && channel.amountFen !== Number(payment.amount_fen)) {
        diffs.push({
          entityType: "payment",
          entityId: payment.id,
          discrepancyCode: "AMOUNT_MISMATCH",
          expectedFen: Number(payment.amount_fen),
          actualFen: channel.amountFen,
        });
      }
    }

    const refunds = await client.query<any>(
      `SELECT id, state, total_fen, merchant_refund_no FROM refunds WHERE requested_at >= $1 AND requested_at < $2`,
      [start.toISOString(), end.toISOString()],
    );
    for (const refund of refunds.rows) {
      refundCount += 1;
      const channel = await provider.queryRefund(refund.merchant_refund_no);
      const localSucceeded = refund.state === "SUCCEEDED";
      const channelSucceeded = channel.state === "SUCCEEDED";
      if (localSucceeded && !channelSucceeded) {
        diffs.push({
          entityType: "refund",
          entityId: refund.id,
          discrepancyCode: "LOCAL_REFUND_SUCCEEDED_CHANNEL_NOT",
          expectedFen: Number(refund.total_fen),
          actualFen: null,
        });
      } else if (!localSucceeded && channelSucceeded) {
        diffs.push({
          entityType: "refund",
          entityId: refund.id,
          discrepancyCode: "CHANNEL_REFUND_SUCCEEDED_LOCAL_NOT",
          expectedFen: null,
          actualFen: channel.amountFen ?? Number(refund.total_fen),
        });
      } else if (localSucceeded && channelSucceeded && channel.amountFen != null && channel.amountFen !== Number(refund.total_fen)) {
        diffs.push({
          entityType: "refund",
          entityId: refund.id,
          discrepancyCode: "AMOUNT_MISMATCH",
          expectedFen: Number(refund.total_fen),
          actualFen: channel.amountFen,
        });
      }
    }

    for (const diff of diffs) {
      await client.query(
        `INSERT INTO reconciliation_items (reconciliation_id, entity_type, entity_id, discrepancy_code, expected_fen, actual_fen)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [reconciliationId, diff.entityType, diff.entityId, diff.discrepancyCode, diff.expectedFen, diff.actualFen],
      );
    }
    const state = diffs.length ? "DIFFERENCES" : "MATCHED";
    await client.query(
      `UPDATE reconciliations SET state=$2, totals_json=$3 WHERE id=$1`,
      [
        reconciliationId,
        state,
        JSON.stringify({
          paymentCount,
          refundCount,
          differenceCount: diffs.length,
          completedAt: now.toISOString(),
        }),
      ],
    );
    await client.query(`UPDATE scheduled_jobs SET state='DONE' WHERE job_key=$1`, [
      `reconciliation:${recon.provider}:${businessDateString(recon.business_date)}:${recon.run_version}`,
    ]);
    await writeAudit(
      {
        actorId: recon.checked_by,
        actorType: "STAFF",
        action: "RECONCILIATION_COMPLETED",
        resourceType: "reconciliation",
        resourceId: reconciliationId,
        reason: `${state}:${diffs.length}`,
      },
      client,
    );
    return { state, differenceCount: diffs.length };
  });
}

export async function listReconciliations(input: { limit?: number } = {}): Promise<ReconciliationView[]> {
  const limit = Math.min(Math.max(input.limit ?? 30, 1), 100);
  const result = await query<any>(
    `SELECT r.*, (
       SELECT count(*) FROM reconciliation_items i WHERE i.reconciliation_id=r.id AND i.state='OPEN'
     ) AS open_items
     FROM reconciliations r ORDER BY r.business_date DESC, r.run_version DESC LIMIT ${limit}`,
    [],
  );
  return Promise.all(result.rows.map((row) => toReconciliationView(row, Number(row.open_items))));
}

export async function getReconciliationDetail(reconciliationId: string) {
  const result = await query<any>(`SELECT * FROM reconciliations WHERE id=$1`, [reconciliationId]);
  const recon = result.rows[0];
  if (!recon) throw new AppError("RESOURCE_NOT_FOUND");
  const items = await query<any>(`SELECT * FROM reconciliation_items WHERE reconciliation_id=$1 ORDER BY id`, [
    reconciliationId,
  ]);
  return {
    reconciliation: await toReconciliationView(recon, items.rows.filter((item) => item.state === "OPEN").length),
    items: items.rows.map((item) => ({
      id: item.id,
      entityType: item.entity_type,
      entityId: item.entity_id,
      discrepancyCode: item.discrepancy_code,
      expectedFen: item.expected_fen === null ? null : Number(item.expected_fen),
      actualFen: item.actual_fen === null ? null : Number(item.actual_fen),
      state: item.state,
      resolution: item.resolution,
    })),
  };
}

const RECON_RESOLUTION_CODES = new Set(["CHANNEL_CONFIRMED", "LOCAL_FOLLOWUP", "DUPLICATE_ENTRY", "LOGGED"]);

export async function resolveReconciliationItem(input: {
  itemId: string;
  actorId: string;
  resolutionCode: string;
  reason: string;
  now?: Date;
}) {
  if (!RECON_RESOLUTION_CODES.has(input.resolutionCode)) {
    throw new AppError("VALIDATION_FAILED", { fieldErrors: { resolutionCode: "处理方式不合法。" } });
  }
  const now = input.now ?? new Date();
  return withTransaction(async (client) => {
    const row = await client.query<{ state: string }>(`SELECT state FROM reconciliation_items WHERE id=$1 FOR UPDATE`, [
      input.itemId,
    ]);
    if (!row.rowCount) throw new AppError("RESOURCE_NOT_FOUND");
    if (row.rows[0]!.state !== "OPEN") throw new AppError("ORDER_STATE_CONFLICT", { message: "该差异已处理。" });
    await client.query(`UPDATE reconciliation_items SET state='RESOLVED', resolution=$2 WHERE id=$1`, [
      input.itemId,
      `${input.resolutionCode}：${input.reason}`,
    ]);
    await writeAudit(
      {
        actorId: input.actorId,
        actorType: "STAFF",
        action: "RECONCILIATION_ITEM_RESOLVED",
        resourceType: "reconciliation_item",
        resourceId: input.itemId,
        reason: `${input.resolutionCode}:${input.reason}`,
      },
      client,
    );
    return { state: "RESOLVED" as const };
  });
}
