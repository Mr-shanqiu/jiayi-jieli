import { query } from "../db/client.ts";
import { writeAudit } from "../services/audit.ts";
import { expireStaleRequests } from "../services/order.ts";
import { expirePaymentHolds, redispatchOpenRefundsForOrder, redispatchRefund } from "../services/funds.ts";
import { runInspectionTimeouts } from "../services/fulfillment.ts";
import { lapseExpiredLegalHolds, runDisputeDeadlines } from "../services/dispute.ts";
import { runRestrictionExpiry } from "../services/staff.ts";
import { executeReconciliation } from "../services/financeAdmin.ts";

/**
 * 后台任务轮询器（T-14）。
 *
 * 设计要点（NFR-02/AC-107/109）：
 * - 一切状态在数据库：租约（lease_until）过期可被接管，进程重启不丢任务；
 * - 认领与执行分离：先原子认领（SKIP LOCKED，避免多 worker 重复执行），再按类型执行幂等动作；
 * - 失败退避重试，超过尝试上限置 FAILED 并写 WORKER_JOB_FAILED 审计（“告警”最小实现）；
 * - WAIT 语义：条件尚未到点（如保全未到期、渠道重试窗口未到）不计失败，到点再检。
 *
 * 已知边界：渠道结算派遣（SETTLEMENT_DISPATCH）在 T-16 接入真实渠道前不会成功，
 * 保持 WAIT 并记录 last_error，不虚构成功、也不误报失败。
 */

const LEASE_MS = 120_000;
const BACKOFF_MS = 60_000;
const WAIT_DEFAULT_MS = 5 * 60_000;
const MAX_ATTEMPTS = 5;

export interface ClaimedJob {
  id: string;
  job_key: string;
  job_type: string;
  resource_id: string | null;
  attempts: number;
  payload: Record<string, unknown> | null;
}

type Outcome =
  | { kind: "DONE" }
  | { kind: "WAIT"; dueAt?: Date; note?: string }
  | { kind: "RETRY"; error: string }
  | { kind: "FAIL"; error: string };

/** 原子认领到期任务；RUNNING 且租约过期的任务可被接管（AC-107）。 */
export async function claimDueJobs(input: { now: Date; limit?: number }): Promise<ClaimedJob[]> {
  const limit = input.limit ?? 20;
  const leaseUntil = new Date(input.now.getTime() + LEASE_MS);
  const result = await query<ClaimedJob>(
    `UPDATE scheduled_jobs
        SET state='RUNNING', lease_until=$2, attempts=attempts+1
      WHERE id IN (
        SELECT id FROM scheduled_jobs
         WHERE (state='PENDING' AND due_at <= $1)
            OR (state='RUNNING' AND lease_until IS NOT NULL AND lease_until < $1)
         ORDER BY due_at
         LIMIT $3
         FOR UPDATE SKIP LOCKED)
      RETURNING id, job_key, job_type, resource_id, attempts, payload`,
    [input.now.toISOString(), leaseUntil.toISOString(), limit],
  );
  return result.rows;
}

async function finishJob(job: ClaimedJob, outcome: Outcome, now: Date): Promise<"DONE" | "WAIT" | "RETRY" | "FAILED"> {
  if (outcome.kind === "DONE") {
    await query(`UPDATE scheduled_jobs SET state='DONE', lease_until=NULL, last_error=NULL WHERE id=$1`, [job.id]);
    return "DONE";
  }
  if (outcome.kind === "WAIT") {
    // 等待型不改判为失败：回退尝试计数，到点再检。
    await query(
      `UPDATE scheduled_jobs SET state='PENDING', lease_until=NULL, due_at=$2, last_error=$3, attempts=GREATEST(attempts-1,0)
       WHERE id=$1`,
      [job.id, (outcome.dueAt ?? new Date(now.getTime() + WAIT_DEFAULT_MS)).toISOString(), outcome.note ?? null],
    );
    return "WAIT";
  }
  const attempts = Number(job.attempts);
  if (outcome.kind === "FAIL" || attempts >= MAX_ATTEMPTS) {
    await query(`UPDATE scheduled_jobs SET state='FAILED', lease_until=NULL, last_error=$2 WHERE id=$1`, [
      job.id,
      outcome.error,
    ]);
    await writeAudit({
      actorId: null,
      actorType: "SYSTEM",
      action: "WORKER_JOB_FAILED",
      resourceType: "scheduled_job",
      resourceId: job.id,
      reason: `${job.job_type}: ${outcome.error}`,
    });
    return "FAILED";
  }
  await query(`UPDATE scheduled_jobs SET state='PENDING', lease_until=NULL, due_at=$2, last_error=$3 WHERE id=$1`, [
    job.id,
    new Date(now.getTime() + BACKOFF_MS).toISOString(),
    outcome.error,
  ]);
  return "RETRY";
}

async function orderState(orderId: string | null): Promise<string | null> {
  if (!orderId) return null;
  const row = await query<{ state: string }>(`SELECT state FROM orders WHERE id=$1`, [orderId]);
  return row.rows[0]?.state ?? null;
}

async function executeScheduledJob(job: ClaimedJob, now: Date): Promise<Outcome> {
  switch (job.job_type) {
    case "ORDER_REVIEW_EXPIRY": {
      await expireStaleRequests(now);
      const state = await orderState(job.resource_id);
      if (state === null) return { kind: "DONE" };
      if (state !== "REQUESTED") return { kind: "DONE" };
      const row = await query<{ review_expires_at: Date }>(`SELECT review_expires_at FROM orders WHERE id=$1`, [job.resource_id]);
      const due = row.rows[0]?.review_expires_at;
      if (due && new Date(due).getTime() > now.getTime()) return { kind: "WAIT", dueAt: new Date(due) };
      return { kind: "RETRY", error: "ORDER_REVIEW_EXPIRY_NOT_APPLIED" };
    }
    case "ORDER_PAYMENT_HOLD_EXPIRY": {
      await expirePaymentHolds(now);
      const state = await orderState(job.resource_id);
      if (state === null) return { kind: "DONE" };
      if (state !== "AWAITING_PAYMENT") return { kind: "DONE" };
      const row = await query<{ hold_expires_at: Date | null }>(`SELECT hold_expires_at FROM orders WHERE id=$1`, [job.resource_id]);
      const due = row.rows[0]?.hold_expires_at;
      if (due && new Date(due).getTime() > now.getTime()) return { kind: "WAIT", dueAt: new Date(due) };
      return { kind: "RETRY", error: "HOLD_EXPIRY_NOT_APPLIED" };
    }
    case "INSPECTION_DEADLINE": {
      await runInspectionTimeouts(now);
      const row = await query(
        `SELECT 1 FROM inspections i JOIN orders o ON o.id=i.order_id
         WHERE i.order_id=$1 AND i.state='PENDING' AND o.state='INSPECTING' LIMIT 1`,
        [job.resource_id],
      );
      return row.rowCount ? { kind: "RETRY", error: "INSPECTION_STILL_PENDING" } : { kind: "DONE" };
    }
    case "DISPUTE_DEADLINE": {
      await runDisputeDeadlines(now);
      const row = await query<{ state: string; legal_hold_review_due_at: Date | null; legal_hold_recorded_by: string | null }>(
        `SELECT state, legal_hold_review_due_at, legal_hold_recorded_by FROM disputes WHERE id=$1`,
        [job.resource_id],
      );
      const dispute = row.rows[0];
      if (!dispute) return { kind: "DONE" };
      if (["RESOLVED", "AGREED", "REFUNDING"].includes(dispute.state)) return { kind: "DONE" };
      if (dispute.state === "EXTERNAL_HOLD") {
        // 保全有效期内不释放；到期由扫描自动失效后继续处理。
        return { kind: "WAIT", dueAt: dispute.legal_hold_review_due_at ? new Date(dispute.legal_hold_review_due_at) : undefined };
      }
      return { kind: "RETRY", error: "DISPUTE_DEADLINE_NOT_APPLIED" };
    }
    case "DISPUTE_LEGAL_HOLD_REVIEW": {
      await lapseExpiredLegalHolds(now);
      const row = await query<{ legal_hold_recorded_by: string | null; legal_hold_reviewed_by: string | null; legal_hold_review_due_at: Date | null }>(
        `SELECT legal_hold_recorded_by, legal_hold_reviewed_by, legal_hold_review_due_at FROM disputes WHERE id=$1`,
        [job.resource_id],
      );
      const dispute = row.rows[0];
      if (!dispute || !dispute.legal_hold_recorded_by || dispute.legal_hold_reviewed_by) return { kind: "DONE" };
      const due = dispute.legal_hold_review_due_at;
      if (due && new Date(due).getTime() > now.getTime()) return { kind: "WAIT", dueAt: new Date(due) };
      return { kind: "RETRY", error: "LEGAL_HOLD_LAPSE_NOT_APPLIED" };
    }
    case "RESTRICTION_EXPIRY": {
      await runRestrictionExpiry(now);
      const row = await query<{ lifted_at: Date | null; expires_at: Date | null }>(
        `SELECT lifted_at, expires_at FROM user_restrictions WHERE id=$1`,
        [job.resource_id],
      );
      const restriction = row.rows[0];
      if (!restriction || restriction.lifted_at) return { kind: "DONE" };
      if (restriction.expires_at && new Date(restriction.expires_at).getTime() > now.getTime()) {
        return { kind: "WAIT", dueAt: new Date(restriction.expires_at) };
      }
      return { kind: "RETRY", error: "RESTRICTION_EXPIRY_NOT_APPLIED" };
    }
    case "RECONCILIATION_RUN": {
      if (!job.resource_id) return { kind: "FAIL", error: "RECONCILIATION_RUN_MISSING_RESOURCE" };
      await executeReconciliation(job.resource_id, { now });
      const row = await query<{ state: string }>(`SELECT state FROM reconciliations WHERE id=$1`, [job.resource_id]);
      const recon = row.rows[0];
      if (!recon) return { kind: "DONE" };
      return recon.state === "RUNNING" ? { kind: "RETRY", error: "RECONCILIATION_STILL_RUNNING" } : { kind: "DONE" };
    }
    case "REFUND_DISPATCH": {
      if (!job.resource_id) return { kind: "FAIL", error: "REFUND_DISPATCH_MISSING_RESOURCE" };
      await redispatchRefund(job.resource_id, { now });
      const row = await query<{ state: string; retry_after: Date | null }>(
        `SELECT state, retry_after FROM refunds WHERE id=$1`,
        [job.resource_id],
      );
      const refund = row.rows[0];
      if (!refund) return { kind: "DONE" };
      if (refund.state === "SUCCEEDED") return { kind: "DONE" };
      if (refund.retry_after && new Date(refund.retry_after).getTime() > now.getTime()) {
        return { kind: "WAIT", dueAt: new Date(refund.retry_after) };
      }
      if (refund.state === "UNKNOWN" || refund.state === "PROCESSING" || refund.state === "REQUESTED") {
        return { kind: "WAIT" };
      }
      return { kind: "RETRY", error: `REFUND_STATE_${refund.state}` };
    }
    case "ORDER_LATE_PAYMENT_REFUND":
    case "INSPECTION_TIMEOUT_REFUND":
    case "CLEANING_NO_EVIDENCE_REFUND": {
      if (!job.resource_id) return { kind: "FAIL", error: `${job.job_type}_MISSING_RESOURCE` };
      const { open } = await redispatchOpenRefundsForOrder(job.resource_id, { now });
      return open > 0 ? { kind: "WAIT" } : { kind: "DONE" };
    }
    case "SETTLEMENT_DISPATCH": {
      // 渠道结算/打款能力在 T-16 接入前不可用：不虚构成功，也不误报失败。
      return { kind: "WAIT", dueAt: new Date(now.getTime() + 24 * 3600_000), note: "SETTLEMENT_CHANNEL_UNAVAILABLE_PENDING_T16" };
    }
    default:
      return { kind: "FAIL", error: `UNKNOWN_JOB_TYPE:${job.job_type}` };
  }
}

export interface WorkerTickStats {
  claimed: number;
  done: number;
  waiting: number;
  retried: number;
  failed: number;
}

/** 执行一轮：认领并处理全部到期任务。 */
export async function runWorkerTick(input: { now?: Date; limit?: number } = {}): Promise<WorkerTickStats> {
  const now = input.now ?? new Date();
  const jobs = await claimDueJobs({ now, limit: input.limit ?? 20 });
  const stats: WorkerTickStats = { claimed: jobs.length, done: 0, waiting: 0, retried: 0, failed: 0 };
  for (const job of jobs) {
    let outcome: Outcome;
    try {
      outcome = await executeScheduledJob(job, now);
    } catch (error) {
      outcome = { kind: "RETRY", error: error instanceof Error ? error.message : String(error) };
    }
    const final = await finishJob(job, outcome, now);
    if (final === "DONE") stats.done += 1;
    else if (final === "WAIT") stats.waiting += 1;
    else if (final === "RETRY") stats.retried += 1;
    else stats.failed += 1;
  }
  return stats;
}

/* ------------------------------ outbox 投递 ------------------------------ */

export interface ClaimedOutboxRow {
  id: string;
  event_key: string;
  event_type: string;
  attempts: number;
}

/** 当前 P0 的“投递渠道”仅为站内：通知/事件在业务事务内已写入并可见（含审计镜像）。 */
const INTERNAL_EVENT_TYPES = new Set(["NOTIFICATION_CREATED", "ACCOUNT_CREATED", "DRESS_SUBMITTED"]);

export async function claimOutbox(input: { now: Date; limit?: number }): Promise<ClaimedOutboxRow[]> {
  const limit = input.limit ?? 50;
  const lockUntil = new Date(input.now.getTime() + LEASE_MS);
  const result = await query<ClaimedOutboxRow>(
    `UPDATE outbox
        SET state='PROCESSING', locked_until=$2, attempts=attempts+1
      WHERE id IN (
        SELECT id FROM outbox
         WHERE (state='PENDING' AND available_at <= $1)
            OR (state='PROCESSING' AND locked_until IS NOT NULL AND locked_until < $1)
         ORDER BY available_at
         LIMIT $3
         FOR UPDATE SKIP LOCKED)
      RETURNING id, event_key, event_type, attempts`,
    [input.now.toISOString(), lockUntil.toISOString(), limit],
  );
  return result.rows;
}

/** 处理一批 outbox：站内/内部事件标记投递完成；未知事件退避重试，上限后告警。 */
export async function processOutboxBatch(input: { now?: Date; limit?: number } = {}): Promise<{ processed: number; failed: number }> {
  const now = input.now ?? new Date();
  const rows = await claimOutbox({ now, limit: input.limit });
  let failed = 0;
  for (const row of rows) {
    if (INTERNAL_EVENT_TYPES.has(row.event_type)) {
      // 站内渠道：业务事务已保证可见性（AC-109：状态与 outbox 同事务）；此处仅确认投递。
      await query(`UPDATE outbox SET state='DONE', locked_until=NULL, last_error=NULL, updated_at=now() WHERE id=$1`, [row.id]);
      continue;
    }
    if (Number(row.attempts) >= MAX_ATTEMPTS) {
      await query(`UPDATE outbox SET state='FAILED', locked_until=NULL, last_error=$2, updated_at=now() WHERE id=$1`, [
        row.id,
        `UNSUPPORTED_EVENT_TYPE:${row.event_type}`,
      ]);
      await writeAudit({
        actorId: null,
        actorType: "SYSTEM",
        action: "WORKER_OUTBOX_FAILED",
        resourceType: "outbox",
        resourceId: row.id,
        reason: row.event_type,
      });
      failed += 1;
      continue;
    }
    await query(
      `UPDATE outbox SET state='PENDING', locked_until=NULL, available_at=$2, last_error=$3, updated_at=now() WHERE id=$1`,
      [row.id, new Date(now.getTime() + BACKOFF_MS).toISOString(), `UNSUPPORTED_EVENT_TYPE:${row.event_type}`],
    );
  }
  return { processed: rows.length, failed };
}
