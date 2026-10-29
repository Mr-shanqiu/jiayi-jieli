import type { PoolClient } from "pg";
import { query, withTransaction } from "../db/client.ts";
import { AppError } from "../http/errors.ts";
import { DEFAULT_POLICY } from "../../../shared/protocol.ts";
import { writeOrderEvent } from "../domain/order.ts";
import type {
  AcceptProposalInput,
  OpenDisputeInput,
  ProposeInput,
} from "../domain/dispute.ts";
import { writeAudit } from "./audit.ts";
import { notify } from "./notify.ts";
import { addHours, isoDate } from "../util/time.ts";
import {
  ACCOUNTS,
  createRefundInTransaction,
  maybeCloseFinances,
  postLedger,
  requestRefund,
  reserveAllocation,
  type RefundRow,
} from "./funds.ts";
import { getPaymentProvider } from "../providers/payment.ts";

/**
 * 争议与质量问题（T-12，BR-09）。
 *
 * 规则边界：
 * 1. 赔付上限 = min(主张金额, 约定价值, 尚未退回押金 − 其他争议保留)，由服务端计算（AC-087）。
 * 2. 主张成立前只做“争议保留”，不是赔付分配；保留期间押金仍可退未被争议的部分（AC-086）。
 * 3. 方案按版本号递增；同意必须带版本，旧版本的同意不能继承，沉默不算同意（AC-089）。
 * 4. 双方接受同一版本才在**同一资金锁事务**里消费保留 + 建赔付/退款分配，只执行一次（AC-090）。
 * 5. 14 天无协议且无有效法律保全 → 争议保留自动退回（AC-091）。
 * 6. 法律保全必须两人接力：录入人不等于复核人，缺复审到期自动失效（AC-092）。
 * 7. 免押订单没有“从银行卡扣款”的能力；争议只能以站内协商/站外合法处理结案（AC-093）。
 */

interface DisputeRow {
  id: string;
  order_id: string;
  opened_by: string;
  type: string;
  requested_fen: string;
  reserved_deposit_fen: string;
  state: string;
  opened_at: Date;
  resolution_due_at: Date;
  resolution: string | null;
  legal_hold_ref: string | null;
  review_due_at: Date | null;
  legal_hold_scope: string | null;
  legal_hold_recorded_by: string | null;
  legal_hold_reviewed_by: string | null;
  legal_hold_reviewed_at: Date | null;
  legal_hold_review_due_at: Date | null;
  version: string;
}

interface OrderForDispute {
  id: string;
  order_no: string;
  borrower_id: string;
  owner_id: string;
  dress_id: string;
  state: string;
  version: string;
  quote_snapshot_json: {
    cleaningCapFen: number;
    depositFen: number;
    agreedValueFen?: number;
    totalFen: number;
  };
}

const DISPUTE_COLUMNS = `id, order_id, opened_by, type, requested_fen, reserved_deposit_fen, state,
  opened_at, resolution_due_at, resolution, legal_hold_ref, review_due_at, legal_hold_scope,
  legal_hold_recorded_by, legal_hold_reviewed_by, legal_hold_reviewed_at, legal_hold_review_due_at, version`;

const ORDER_COLUMNS = `id, order_no, borrower_id, owner_id, dress_id, state, version, quote_snapshot_json`;

async function lockOrder(client: PoolClient, orderId: string): Promise<OrderForDispute> {
  const result = await client.query<OrderForDispute>(`SELECT ${ORDER_COLUMNS} FROM orders WHERE id=$1 FOR UPDATE`, [orderId]);
  const row = result.rows[0];
  if (!row) throw new AppError("RESOURCE_NOT_FOUND");
  return row;
}

async function lockDispute(client: PoolClient, disputeId: string): Promise<DisputeRow> {
  const result = await client.query<DisputeRow>(`SELECT ${DISPUTE_COLUMNS} FROM disputes WHERE id=$1 FOR UPDATE`, [disputeId]);
  const row = result.rows[0];
  if (!row) throw new AppError("RESOURCE_NOT_FOUND");
  return row;
}

/** 照片必须是本人已处理完成的 DISPUTE 素材；别人的图不能当证据（AC-094）。 */
async function assertEvidenceAssets(client: PoolClient, submitterId: string, assetIds: string[]): Promise<string[]> {
  const unique = [...new Set(assetIds)];
  if (unique.length === 0) return [];
  const rows = await client.query<{ id: string; state: string; purpose: string; owner_id: string }>(
    `SELECT id, state, purpose, owner_id FROM assets WHERE id = ANY($1::uuid[])`,
    [unique],
  );
  const byId = new Map(rows.rows.map((row) => [row.id, row]));
  for (const id of unique) {
    const asset = byId.get(id);
    if (!asset || asset.owner_id !== submitterId) throw new AppError("ASSET_NOT_OWNED");
    if (asset.state !== "READY") throw new AppError("ASSET_NOT_READY");
    if (asset.purpose !== "DISPUTE") {
      throw new AppError("VALIDATION_FAILED", { fieldErrors: { evidenceAssetIds: "争议证据请使用 DISPUTE 用途上传。" } });
    }
  }
  return unique;
}

/**
 * 押金可用额度：
 * - available = 实收 − Σ 已占用分配（RESERVED / IN_FLIGHT / SUCCEEDED）。
 * - 仍被其他争议保留的部分也从可用额度里扣掉（争议保留不建分配）。
 * 只有 available 才是“还能拿来退/赔”的钱，避免同一笔押金被两次占用。
 */
async function depositAvailability(
  client: PoolClient,
  orderId: string,
  excludeDisputeId?: string,
): Promise<{ received: number; allocated: number; otherHeld: number; available: number }> {
  const result = await client.query<{ received: string | null; allocated: string | null }>(
    `SELECT
       COALESCE((
         SELECT sum(fc.received_fen) FROM fund_components fc
         JOIN payments p ON p.id = fc.payment_id
         WHERE p.order_id=$1 AND p.state='PAID' AND fc.component_type='DEPOSIT'
       ),0)::text AS received,
       COALESCE((
         SELECT sum(fa.amount_fen) FROM fund_allocations fa
         JOIN fund_components fc ON fc.id = fa.component_id
         JOIN payments p ON p.id = fc.payment_id
         WHERE p.order_id=$1 AND fc.component_type='DEPOSIT' AND fa.state IN ('RESERVED','IN_FLIGHT','SUCCEEDED')
       ),0)::text AS allocated`,
    [orderId],
  );
  const received = Number(result.rows[0]?.received ?? 0);
  const allocated = Number(result.rows[0]?.allocated ?? 0);
  const otherHeld = await otherReservedFen(client, orderId, excludeDisputeId);
  return { received, allocated, otherHeld, available: Math.max(0, received - allocated - otherHeld) };
}

/** 其他争议已经占用的保留，新争议不能与它争同一笔押金。 */
async function otherReservedFen(client: PoolClient, orderId: string, excludeDisputeId?: string): Promise<number> {
  const result = await client.query<{ held: string }>(
    `SELECT COALESCE(sum(reserved_deposit_fen),0)::text AS held FROM disputes
     WHERE order_id=$1 AND state IN ('OPEN','NEGOTIATING','AGREED','REFUNDING')
       AND ($2::uuid IS NULL OR id <> $2::uuid)`,
    [orderId, excludeDisputeId ?? null],
  );
  return Number(result.rows[0]?.held ?? 0);
}

/**
 * 争议可保留上限：min(主张, 约定价值, 押金可用额度)。
 * agreedValueFen 为 0（老订单快照缺失）时退回押金口径，不凭空放大。
 */
async function capFor(client: PoolClient, order: OrderForDispute, requestedFen: number, excludeDisputeId?: string) {
  const deposit = await depositAvailability(client, order.id, excludeDisputeId);
  const agreedValue = Number(order.quote_snapshot_json.agreedValueFen ?? 0) || deposit.received;
  const capFen = Math.max(0, Math.min(requestedFen, agreedValue, deposit.available));
  return { requestedFen, capFen, agreedValueFen: agreedValue, availableFen: deposit.available };
}

/* ------------------------------ 开启争议 ------------------------------ */

/**
 * 开启争议并冻结相应押金（AC-086）。
 * - 无完整证据 → 不创建有效冻结（AC-085）。
 * - 超出上限 → 422，不凭空扣钱，不产生负余额（AC-087）。
 * - 冻结之外的押金立即申请退款，不等争议结束。
 */
export async function openDispute(input: {
  orderId: string;
  actorId: string;
  body: OpenDisputeInput;
  now?: Date;
  requestId?: string;
}) {
  const now = input.now ?? new Date();
  const prepared = await withTransaction(async (client) => {
    const order = await lockOrder(client, input.orderId);
    const isOwner = order.owner_id === input.actorId;
    const isBorrower = order.borrower_id === input.actorId;
    if (!isOwner && !isBorrower) throw new AppError("RESOURCE_NOT_FOUND");
    // 损坏/遗失只能由所有者主张；质量问题双方都可以提出（BR-09）。
    if (input.body.type !== "QUALITY" && !isOwner) {
      throw new AppError("FORBIDDEN", { message: "损坏或遗失主张只能由衣主在收回核验时提出。" });
    }
    if (["REQUESTED", "AWAITING_PAYMENT", "CANCELLED", "EXPIRED", "REJECTED"].includes(order.state)) {
      throw new AppError("ORDER_STATE_CONFLICT", { message: "这笔订单还没有进入可争议的履约阶段。" });
    }
    const evidence = await assertEvidenceAssets(client, input.actorId, input.body.evidenceAssetIds);
    const quote = await assertEvidenceAssets(client, input.actorId, input.body.quoteAssetIds ?? []);
    if (evidence.length < 2) {
      throw new AppError("DISPUTE_AMOUNT_INVALID", {
        message: "证据不足，暂不冻结押金。请补齐能对比前后状态的照片后再提交。",
        fieldErrors: { evidenceAssetIds: "至少需要 2 张能说明问题的证据照片。" },
      });
    }

    const existing = await client.query<{ id: string; state: string }>(
      `SELECT id, state FROM disputes WHERE order_id=$1 AND state IN ('OPEN','NEGOTIATING','AGREED','REFUNDING')`,
      [order.id],
    );
    if (existing.rowCount) {
      throw new AppError("ORDER_STATE_CONFLICT", { message: "这笔订单已有进行中的争议，请在原争议里补充证据。" });
    }

    const cap = await capFor(client, order, input.body.requestedFen);
    if (cap.requestedFen > cap.capFen) {
      throw new AppError("DISPUTE_AMOUNT_INVALID", {
        message: `主张金额超过可处理上限 ¥${(cap.capFen / 100).toFixed(2)}（受约定价值、未退押金与已有保留限制）。`,
        fieldErrors: { requestedFen: `本次最多可主张 ¥${(cap.capFen / 100).toFixed(2)}。` },
      });
    }

    const dueAt = addHours(now, DEFAULT_POLICY.disputeResolutionDays * 24);
    const dispute = await client.query<DisputeRow>(
      `INSERT INTO disputes (order_id, opened_by, type, requested_fen, reserved_deposit_fen, state, opened_at, resolution_due_at)
       VALUES ($1,$2,$3,$4,$4,'OPEN',$5,$6) RETURNING ${DISPUTE_COLUMNS}`,
      [order.id, input.actorId, input.body.type, cap.capFen, now.toISOString(), dueAt.toISOString()],
    );
    const row = dispute.rows[0]!;
    await client.query(
      `INSERT INTO dispute_evidence (dispute_id, submitted_by, asset_ids, statement)
       VALUES ($1,$2,$3,$4)`,
      [row.id, input.actorId, [...evidence, ...quote], input.body.description],
    );
    if (input.body.accessoriesClaimed.length > 0) {
      await client.query(
        `INSERT INTO operational_cases (type, resource_type, resource_id, priority, due_at, resolution)
         VALUES ('DISPUTE_EVIDENCE','dispute',$1,20,$2,$3)`,
        [row.id, addHours(now, 24).toISOString(), `配件核对：${input.body.accessoriesClaimed.slice(0, 10).join("、")}`],
      );
    }
    await client.query(
      `INSERT INTO scheduled_jobs (job_key, job_type, resource_id, due_at, payload)
       VALUES ($1,'DISPUTE_DEADLINE',$2,$3,$4) ON CONFLICT (job_key) DO NOTHING`,
      [`dispute-deadline:${row.id}`, row.id, dueAt.toISOString(), JSON.stringify({ disputeId: row.id })],
    );
    await writeOrderEvent(client, {
      orderId: order.id,
      eventKey: `dispute-opened:${row.id}`,
      fromState: order.state,
      toState: order.state,
      eventType: "DISPUTE_OPENED",
      actorType: "USER",
      actorId: input.actorId,
      reason: `${input.body.type}:${cap.capFen}`,
    });
    const counterpart = isOwner ? order.borrower_id : order.owner_id;
    await notify(client, {
      userId: counterpart,
      eventKey: `dispute-opened:${row.id}`,
      title: "对方提交了争议，押金部分保留",
      body: `主张 ¥${(cap.capFen / 100).toFixed(2)}，请在 ${isoDate(dueAt)} 前回复方案或补充证据。未达成一致时保留部分将按规则退回。`,
      targetPath: isOwner ? "/me/borrowing" : "/me/lending",
    });
    await writeAudit(
      {
        actorId: input.actorId,
        actorType: "USER",
        action: "DISPUTE_OPENED",
        resourceType: "dispute",
        resourceId: row.id,
        reason: `${input.body.type};requested=${input.body.requestedFen};reserved=${cap.capFen}`,
        requestId: input.requestId,
      },
      client,
    );
    return { dispute: row, order, cap };
  });

  // 争议外的押金立即退款：保留多少、退多少都在同一口径下计算（AC-086）。
  const refundableFen = prepared.cap.availableFen - prepared.cap.capFen;
  let refund: { refund: { totalFen: number; state: string } } | null = null;
  if (refundableFen > 0) {
    refund = await requestRefund({
      orderId: prepared.order.id,
      reasonCode: "DISPUTE_UNCONTESTED_DEPOSIT",
      requestedBy: input.actorId,
      items: [{ componentType: "DEPOSIT", amountFen: refundableFen }],
      purpose: `dispute-${prepared.dispute.id}-uncontested`,
    });
  }
  return { ...toDisputeView(prepared.dispute), undisputedRefundFen: refundableFen, refund: refund?.refund ?? null };
}

/* ------------------------------ 证据与方案 ------------------------------ */

export async function appendDisputeEvidence(input: {
  disputeId: string;
  actorId: string;
  body: { statement: string; assetIds: string[]; role: "OWNER" | "BORROWER" };
  now?: Date;
}) {
  const now = input.now ?? new Date();
  return withTransaction(async (client) => {
    const dispute = await lockDispute(client, input.disputeId);
    const order = await lockOrder(client, dispute.order_id);
    assertParticipant(order, input.actorId, input.body.role);
    if (dispute.state === "RESOLVED" || dispute.state === "REFUNDING") {
      throw new AppError("ORDER_STATE_CONFLICT", { message: "争议已进入结案处理，不能再追加证据。" });
    }
    const assets = await assertEvidenceAssets(client, input.actorId, input.body.assetIds);
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO dispute_evidence (dispute_id, submitted_by, asset_ids, statement)
       VALUES ($1,$2,$3,$4) RETURNING id`,
      [dispute.id, input.actorId, assets, input.body.statement],
    );
    await client.query(`UPDATE disputes SET version=version+1 WHERE id=$1`, [dispute.id]);
    const counterpart = input.body.role === "OWNER" ? order.borrower_id : order.owner_id;
    await notify(client, {
      userId: counterpart,
      eventKey: `dispute-evidence:${inserted.rows[0]!.id}`,
      title: "对方补充了争议证据",
      body: "新证据已记录；请在争议页面查看并回复方案。",
      targetPath: input.body.role === "OWNER" ? "/me/borrowing" : "/me/lending",
    });
    return { evidenceId: inserted.rows[0]!.id };
  });
}

function assertParticipant(order: OrderForDispute, actorId: string, role: "OWNER" | "BORROWER") {
  const expected = role === "OWNER" ? order.owner_id : order.borrower_id;
  if (expected !== actorId) throw new AppError("RESOURCE_NOT_FOUND");
}

/**
 * 提出新方案：版本号单调递增，新版本自动使旧版本失效。
 * 退款额与赔付额都必须由服务端校验上限；不接受“随便接受一下”的模糊值。
 */
export async function proposeSettlement(input: {
  disputeId: string;
  actorId: string;
  staff: boolean;
  body: ProposeInput;
  now?: Date;
  requestId?: string;
}) {
  const now = input.now ?? new Date();
  return withTransaction(async (client) => {
    const dispute = await lockDispute(client, input.disputeId);
    const order = await lockOrder(client, dispute.order_id);
    if (!input.staff) assertParticipant(order, input.actorId, input.body.proposedByRole === "OWNER" ? "OWNER" : "BORROWER");
    if (dispute.state === "RESOLVED" || dispute.state === "REFUNDING") {
      throw new AppError("ORDER_STATE_CONFLICT", { message: "争议已结案，不能再提出新方案。" });
    }
    const totalProposed = input.body.compensationFen + input.body.refundFen;
    if (totalProposed <= 0) {
      throw new AppError("DISPUTE_AMOUNT_INVALID", { message: "方案里至少要有一个明确金额。" });
    }
    if (totalProposed > Number(dispute.reserved_deposit_fen)) {
      throw new AppError("DISPUTE_AMOUNT_INVALID", {
        message: `方案总额不能超过已保留的押金 ¥${(Number(dispute.reserved_deposit_fen) / 100).toFixed(2)}。`,
      });
    }
    const next = await client.query<{ v: number }>(
      `SELECT COALESCE(max(version_no),0) + 1 AS v FROM dispute_proposals WHERE dispute_id=$1`,
      [dispute.id],
    );
    const versionNo = Number(next.rows[0]!.v);
    // 新版本使旧版本失效：旧同意的语义不能被继承（AC-089）。
    await client.query(
      `UPDATE dispute_proposals SET superseded_at=$2 WHERE dispute_id=$1 AND superseded_at IS NULL`,
      [dispute.id, now.toISOString()],
    );
    await client.query(
      `INSERT INTO dispute_proposals
        (dispute_id, version_no, compensation_fen, refund_fen, rationale, proposed_by, proposed_by_role)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [dispute.id, versionNo, input.body.compensationFen, input.body.refundFen, input.body.rationale, input.actorId, input.body.proposedByRole],
    );
    const fromState = dispute.state;
    await client.query(
      `UPDATE disputes SET state='NEGOTIATING', version=version+1 WHERE id=$1 AND state IN ('OPEN','NEGOTIATING','EXTERNAL_HOLD')`,
      [dispute.id],
    );
    await client.query(`UPDATE scheduled_jobs SET state='DONE' WHERE job_key=$1 AND state='PENDING'`, [
      `dispute-proposal-nag:${dispute.id}`,
    ]);
    const targets = input.body.proposedByRole === "OWNER" ? [order.borrower_id] : input.body.proposedByRole === "BORROWER" ? [order.owner_id] : [order.owner_id, order.borrower_id];
    for (const userId of targets) {
      await notify(client, {
        userId,
        eventKey: `dispute-proposal:${dispute.id}:${versionNo}`,
        title: input.body.proposedByRole === "STAFF" ? "客服提出了调解方案" : "对方提出了新方案",
        body: `方案 V${versionNo}：赔付 ¥${(input.body.compensationFen / 100).toFixed(2)}、退还押金 ¥${(input.body.refundFen / 100).toFixed(2)}。需要双方明确接受同一版本才生效。`,
        targetPath: userId === order.owner_id ? "/me/lending" : "/me/borrowing",
      });
    }
    await writeOrderEvent(client, {
      orderId: order.id,
      eventKey: `dispute-proposal:${dispute.id}:${versionNo}`,
      fromState,
      toState: "NEGOTIATING",
      eventType: "DISPUTE_PROPOSAL_CREATED",
      actorType: input.staff ? "STAFF" : "USER",
      actorId: input.actorId,
      reason: `V${versionNo}`,
    });
    return { versionNo, state: "NEGOTIATING" };
  });
}

/**
 * 接受方案：必须明确指出接受哪一版。
 * - 版本已过期/不匹配 → 409，不生效。
 * - 部分接受必须给出明确数字，并作为新方案提交（AC-089 的“部分接受形成新方案”）。
 */
export async function acceptProposal(input: {
  disputeId: string;
  actorId: string;
  versionNo: number;
  body: AcceptProposalInput;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  const prepared = await withTransaction(async (client) => {
    const dispute = await lockDispute(client, input.disputeId);
    const order = await lockOrder(client, dispute.order_id);
    assertParticipant(order, input.actorId, input.body.role);
    if (["RESOLVED", "REFUNDING"].includes(dispute.state)) {
      throw new AppError("ORDER_STATE_CONFLICT", { message: "争议已结案。" });
    }
    const proposal = await client.query<{
      id: string;
      version_no: number;
      compensation_fen: string;
      refund_fen: string;
      superseded_at: Date | null;
      borrower_accepted_at: Date | null;
      owner_accepted_at: Date | null;
    }>(
      `SELECT id, version_no, compensation_fen, refund_fen, superseded_at, borrower_accepted_at, owner_accepted_at
       FROM dispute_proposals WHERE dispute_id=$1 AND version_no=$2 FOR UPDATE`,
      [dispute.id, input.versionNo],
    );
    const row = proposal.rows[0];
    if (!row) throw new AppError("RESOURCE_NOT_FOUND");
    if (row.superseded_at) {
      throw new AppError("VERSION_CONFLICT", { message: `方案 V${input.versionNo} 已被新版本取代，请在最新版本上表态。` });
    }
    const isPartial =
      (typeof input.body.acceptedCompensationFen === "number" && input.body.acceptedCompensationFen !== Number(row.compensation_fen)) ||
      (typeof input.body.acceptedRefundFen === "number" && input.body.acceptedRefundFen !== Number(row.refund_fen));
    if (isPartial) {
      // 部分接受不是接受：生成一版以本人数字为准的新方案，等对方明确表态。
      const next = await client.query<{ v: number }>(
        `SELECT COALESCE(max(version_no),0) + 1 AS v FROM dispute_proposals WHERE dispute_id=$1`,
        [dispute.id],
      );
      const versionNo = Number(next.rows[0]!.v);
      const compensationFen = input.body.acceptedCompensationFen ?? Number(row.compensation_fen);
      const refundFen = input.body.acceptedRefundFen ?? Number(row.refund_fen);
      if (compensationFen + refundFen > Number(dispute.reserved_deposit_fen)) {
        throw new AppError("DISPUTE_AMOUNT_INVALID", {
          message: `部分接受的金额之和不能超过已保留押金 ¥${(Number(dispute.reserved_deposit_fen) / 100).toFixed(2)}。`,
        });
      }
      await client.query(`UPDATE dispute_proposals SET superseded_at=$2 WHERE dispute_id=$1 AND superseded_at IS NULL`, [
        dispute.id,
        now.toISOString(),
      ]);
      await client.query(
        `INSERT INTO dispute_proposals
          (dispute_id, version_no, compensation_fen, refund_fen, rationale, proposed_by, proposed_by_role)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [dispute.id, versionNo, compensationFen, refundFen, input.body.note ?? `在 V${input.versionNo} 基础上部分接受`, input.actorId, input.body.role],
      );
      const counterpart = input.body.role === "OWNER" ? order.borrower_id : order.owner_id;
      await notify(client, {
        userId: counterpart,
        eventKey: `dispute-proposal:${dispute.id}:${versionNo}`,
        title: "对方部分接受了方案，形成新版本",
        body: `新方案 V${versionNo}：赔付 ¥${(compensationFen / 100).toFixed(2)}、退还押金 ¥${(refundFen / 100).toFixed(2)}。需要你明确接受或再提方案。`,
        targetPath: input.body.role === "OWNER" ? "/me/borrowing" : "/me/lending",
      });
      return { accepted: false, partial: true, newVersion: versionNo } as const;
    }

    const column = input.body.role === "OWNER" ? "owner_accepted_at" : "borrower_accepted_at";
    await client.query(`UPDATE dispute_proposals SET ${column}=COALESCE($2, now()) WHERE id=$1`, [row.id, now.toISOString()]);
    const fresh = await client.query<{ borrower_accepted_at: Date | null; owner_accepted_at: Date | null }>(
      `SELECT borrower_accepted_at, owner_accepted_at FROM dispute_proposals WHERE id=$1`,
      [row.id],
    );
    const bothAccepted = !!fresh.rows[0]!.borrower_accepted_at && !!fresh.rows[0]!.owner_accepted_at;
    return {
      accepted: true,
      partial: false,
      bothAccepted,
      proposal: { ...row, ...fresh.rows[0]! },
      order,
      dispute,
    } as const;
  });

  if (!prepared.accepted) {
    return prepared;
  }
  if (!prepared.bothAccepted) {
    return { accepted: true, partial: false, bothAccepted: false, state: "NEGOTIATING" };
  }

  // 双方接受同一版本：消费保留 + 建赔付/退款分配必须在同一把资金锁里完成（AC-090）。
  const compensationFen = Number(prepared.proposal.compensation_fen);
  const refundFen = Number(prepared.proposal.refund_fen);
  const settled = await withTransaction(async (client) => {
    const dispute = await lockDispute(client, input.disputeId);
    if (dispute.state === "AGREED" || dispute.state === "RESOLVED" || dispute.state === "REFUNDING") {
      return { alreadySettled: true } as const;
    }
    const order = await lockOrder(client, dispute.order_id);
    const proposal = await client.query<{ id: string; version_no: number; superseded_at: Date | null; borrower_accepted_at: Date | null; owner_accepted_at: Date | null }>(
      `SELECT id, version_no, superseded_at, borrower_accepted_at, owner_accepted_at FROM dispute_proposals
       WHERE dispute_id=$1 AND version_no=$2 FOR UPDATE`,
      [dispute.id, input.versionNo],
    );
    const row = proposal.rows[0];
    if (!row || row.superseded_at || !row.borrower_accepted_at || !row.owner_accepted_at) {
      throw new AppError("VERSION_CONFLICT", { message: "方案在确认过程中发生变化，请在最新版本上重新确认。" });
    }
    await client.query(
      `UPDATE disputes SET state='AGREED', resolution=$2, reserved_deposit_fen=0, version=version+1 WHERE id=$1`,
      [dispute.id, `AGREED_V${input.versionNo}`],
    );
    // 已达成一致：14 天截止任务不再需要执行，避免 worker 无谓扫描。
    await client.query(`UPDATE scheduled_jobs SET state='DONE' WHERE job_key=$1 AND state='PENDING'`, [
      `dispute-deadline:${dispute.id}`,
    ]);
    // 双方已接受同一版本：保留先消费成具体分配，再建赔付/退款；否则保留会被重复计入占用。
    // 先处理赔付分配（押金 → 衣主），再处理退款分配（押金 → 借用者）。
    const deposit = await client.query<{ id: string }>(
      `SELECT fc.id FROM fund_components fc JOIN payments p ON p.id=fc.payment_id
       WHERE p.order_id=$1 AND p.state='PAID' AND fc.component_type='DEPOSIT'`,
      [order.id],
    );
    const depositComponent = deposit.rows[0];
    const allocations: Array<{ id: string; kind: "COMPENSATION" | "REFUND"; amountFen: number }> = [];
    if (compensationFen > 0) {
      if (!depositComponent) throw new AppError("FUNDS_INSUFFICIENT", { message: "订单没有押金实收，不能赔付。" });
      const allocation = await reserveAllocation(client, {
        componentId: depositComponent.id,
        kind: "COMPENSATION",
        amountFen: compensationFen,
        businessRef: `compensation:${dispute.id}`,
        createdBy: null,
        reason: `DISPUTE_V${input.versionNo}`,
      });
      allocations.push({ id: allocation.allocationId, kind: "COMPENSATION", amountFen: compensationFen });
    }
    let refundId: string | null = null;
    let merchantRefundNo: string | null = null;
    if (refundFen > 0) {
      const created = await createRefundInTransaction(client, {
        orderId: order.id,
        reasonCode: "DISPUTE_AGREED",
        requestedBy: null,
        items: [{ componentType: "DEPOSIT", amountFen: refundFen }],
        purpose: `dispute-agreed-${dispute.id}`,
      });
      refundId = created.row.id;
      merchantRefundNo = created.row.merchant_refund_no;
    }
    // 保留的归属已经通过方案落地，清空保留避免继续占用可用余额。
    await writeOrderEvent(client, {
      orderId: order.id,
      eventKey: `dispute-agreed:${dispute.id}:V${input.versionNo}`,
      fromState: order.state,
      toState: order.state,
      eventType: "DISPUTE_AGREED",
      actorType: "SYSTEM",
      reason: `V${input.versionNo}:compensation=${compensationFen};refund=${refundFen}`,
    });
    for (const userId of [order.owner_id, order.borrower_id]) {
      await notify(client, {
        userId,
        eventKey: `dispute-agreed:${dispute.id}`,
        title: "争议已达成一致",
        body: `双方接受方案 V${input.versionNo}：赔付 ¥${(compensationFen / 100).toFixed(2)}，退还押金 ¥${(refundFen / 100).toFixed(2)}。退款到账前显示处理中。`,
        targetPath: userId === order.owner_id ? "/me/lending" : "/me/borrowing",
      });
    }
    await writeAudit(
      {
        actorId: input.actorId,
        actorType: "USER",
        action: "DISPUTE_AGREED",
        resourceType: "dispute",
        resourceId: dispute.id,
        reason: `V${input.versionNo}`,
      },
      client,
    );
    return { alreadySettled: false, allocations, refundId, merchantRefundNo, orderId: order.id, compensationFen, refundFen } as const;
  });

  if (settled.alreadySettled) {
    return { accepted: true, bothAccepted: true, state: "AGREED", duplicate: true };
  }

  // 赔付走“应付赔付”科目；渠道结算资格未认证时进 BLOCKED，绝不假装已打款。
  if (settled.allocations.length > 0) {
    await withTransaction(async (client) => {
      const payment = await client.query<{ id: string }>(
        `SELECT id FROM payments WHERE order_id=$1 AND state='PAID' ORDER BY paid_at DESC LIMIT 1`,
        [settled.orderId],
      );
      for (const allocation of settled.allocations) {
        await client.query(`UPDATE fund_allocations SET state='IN_FLIGHT', updated_at=now() WHERE id=$1`, [allocation.id]);
        await postLedger(client, {
          eventType: "DISPUTE_COMPENSATION_APPROVED",
          legs: [
            { accountCode: ACCOUNTS.DEPOSIT_LIABILITY, debitFen: allocation.amountFen },
            { accountCode: ACCOUNTS.COMPENSATION_PAYABLE, creditFen: allocation.amountFen },
          ],
          paymentId: payment.rows[0]?.id ?? null,
          allocationId: allocation.id,
        });
        await client.query(
          `INSERT INTO settlements (order_id, beneficiary_user_id, amount_fen, type, state, eligibility_snapshot)
           VALUES ($1,$2,$3,'COMPENSATION','BLOCKED',$4)`,
          [
            settled.orderId,
            // 赔付受益人是衣主；具体身份由订单决定，这里通过子查询取。
            (await client.query<{ owner_id: string }>(`SELECT owner_id FROM orders WHERE id=$1`, [settled.orderId])).rows[0]!.owner_id,
            allocation.amountFen,
            JSON.stringify({ reason: "DISPUTE_COMPENSATION", payoutEligibility: "PENDING_PROVIDER_CERT" }),
          ],
        );
        await client.query(
          `INSERT INTO operational_cases (type, resource_type, resource_id, priority)
           VALUES ('COMPENSATION_PAYOUT','fund_allocation',$1,20)`,
          [allocation.id],
        );
      }
    });
  }
  if (settled.refundId) {
    // 渠道退款在事务外发起；失败由任务用同一业务号重试（AC-060）。
    await dispatchRefund(settled.refundId!).catch(() => undefined);
  }
  return {
    accepted: true,
    bothAccepted: true,
    state: "AGREED",
    compensationFen: settled.compensationFen,
    refundFen: settled.refundFen,
  };
}

/** 对已创建的退款调用渠道，并应用结果。 */
async function dispatchRefund(refundId: string): Promise<void> {
  const { applyRefundResult } = await import("./funds.ts");
  const provider = getPaymentProvider();
  const row = await query<RefundRow>(`SELECT * FROM refunds WHERE id=$1`, [refundId]);
  const refund = row.rows[0];
  if (!refund) return;
  const payment = await query<{ merchant_reference: string }>(`SELECT merchant_reference FROM payments WHERE id=$1`, [refund.payment_id]);
  try {
    const result = await provider.refund({
      merchantRefundNo: refund.merchant_refund_no,
      merchantReference: payment.rows[0]!.merchant_reference,
      providerTransactionId: null,
      amountFen: Number(refund.total_fen),
      reason: refund.reason_code,
    });
    await applyRefundResult({
      merchantRefundNo: refund.merchant_refund_no,
      state: result.state === "SUCCEEDED" ? "SUCCEEDED" : result.state === "FAILED" ? "FAILED" : "PROCESSING",
      providerRefundId: result.providerRefundId,
      errorCode: result.errorCode,
      retryAfterMs: result.retryAfterMs,
    });
  } catch {
    await query(
      `UPDATE refunds SET state='UNKNOWN', retry_after=now() + interval '2 minutes', last_error_code='CALL_TIMEOUT', version=version+1
       WHERE id=$1 AND state IN ('REQUESTED','PROCESSING')`,
      [refundId],
    );
  }
}

export async function rejectProposal(input: {
  disputeId: string;
  actorId: string;
  versionNo: number;
  body: { role: "OWNER" | "BORROWER"; reason: string };
  now?: Date;
}) {
  const now = input.now ?? new Date();
  return withTransaction(async (client) => {
    const dispute = await lockDispute(client, input.disputeId);
    const order = await lockOrder(client, dispute.order_id);
    assertParticipant(order, input.actorId, input.body.role);
    if (["RESOLVED", "AGREED", "REFUNDING"].includes(dispute.state)) {
      throw new AppError("ORDER_STATE_CONFLICT", { message: "争议已进入结案流程，不能再拒绝方案。" });
    }
    const proposal = await client.query<{ id: string; superseded_at: Date | null }>(
      `SELECT id, superseded_at FROM dispute_proposals WHERE dispute_id=$1 AND version_no=$2 FOR UPDATE`,
      [dispute.id, input.versionNo],
    );
    const row = proposal.rows[0];
    if (!row) throw new AppError("RESOURCE_NOT_FOUND");
    if (row.superseded_at) throw new AppError("VERSION_CONFLICT", { message: "该方案已被新版本取代。" });
    await client.query(`UPDATE dispute_proposals SET superseded_at=$2 WHERE id=$1 AND superseded_at IS NULL`, [
      row.id,
      now.toISOString(),
    ]);
    await client.query(`UPDATE disputes SET state='NEGOTIATING', version=version+1 WHERE id=$1`, [dispute.id]);
    const counterpart = input.body.role === "OWNER" ? order.borrower_id : order.owner_id;
    await notify(client, {
      userId: counterpart,
      eventKey: `dispute-rejected:${row.id}`,
      title: "对方没有接受方案",
      body: "方案未生效，争议继续协商；你可以提出新方案或补充证据。未达成一致时保留押金会按 14 天规则处理。",
      targetPath: input.body.role === "OWNER" ? "/me/borrowing" : "/me/lending",
    });
    await writeOrderEvent(client, {
      orderId: order.id,
      eventKey: `dispute-rejected:${row.id}`,
      fromState: dispute.state,
      toState: "NEGOTIATING",
      eventType: "DISPUTE_PROPOSAL_REJECTED",
      actorType: "USER",
      actorId: input.actorId,
      reason: input.body.reason,
    });
    return { state: "NEGOTIATING" };
  });
}

/* ------------------------------ 客服处理 ------------------------------ */

/**
 * 客服调解结论。客服不能替代法律授权，也不能自动从站外扣款（AC-093）。
 * - SUPPORT_CLAIM：给出明确赔付额，未获双方一致时只作为调解方案提交双方确认。
 * - REJECT_CLAIM：记录依据后释放保留。
 * - RETURN_TO_PARTIES：把问题退回双方自行协商，保留仍按 14 天规则。
 */
export async function staffResolveDispute(input: {
  disputeId: string;
  staffId: string;
  body: {
    decision: "SUPPORT_CLAIM" | "REJECT_CLAIM" | "RETURN_TO_PARTIES";
    approvedCompensationFen?: number;
    rationale: string;
    normalWearOrCleaningCovered: boolean;
  };
  now?: Date;
  requestId?: string;
}) {
  const now = input.now ?? new Date();
  const prepared = await withTransaction(async (client) => {
    const dispute = await lockDispute(client, input.disputeId);
    const order = await lockOrder(client, dispute.order_id);
    if (dispute.state === "RESOLVED" || dispute.state === "REFUNDING") {
      throw new AppError("ORDER_STATE_CONFLICT", { message: "争议已结案。" });
    }
    const reserved = Number(dispute.reserved_deposit_fen);
    if (input.body.decision === "SUPPORT_CLAIM") {
      const approved = input.body.approvedCompensationFen ?? 0;
      if (approved <= 0) throw new AppError("DISPUTE_AMOUNT_INVALID", { message: "支持主张必须给出明确赔付金额。" });
      if (approved > reserved) {
        throw new AppError("DISPUTE_AMOUNT_INVALID", {
          message: `赔付不能超过争议保留 ¥${(reserved / 100).toFixed(2)}。`,
        });
      }
      // 客服只能提出调解方案；双方接受同一版本后才会真正分配资金（AC-089/090）。
      const next = await client.query<{ v: number }>(
        `SELECT COALESCE(max(version_no),0) + 1 AS v FROM dispute_proposals WHERE dispute_id=$1`,
        [dispute.id],
      );
      const versionNo = Number(next.rows[0]!.v);
      await client.query(`UPDATE dispute_proposals SET superseded_at=$2 WHERE dispute_id=$1 AND superseded_at IS NULL`, [
        dispute.id,
        now.toISOString(),
      ]);
      await client.query(
        `INSERT INTO dispute_proposals (dispute_id, version_no, compensation_fen, refund_fen, rationale, proposed_by, proposed_by_role)
         VALUES ($1,$2,$3,$4,$5,$6,'STAFF')`,
        [dispute.id, versionNo, approved, reserved - approved, input.body.rationale, input.staffId],
      );
      await client.query(`UPDATE disputes SET state='NEGOTIATING', version=version+1 WHERE id=$1`, [dispute.id]);
      for (const userId of [order.owner_id, order.borrower_id]) {
        await notify(client, {
          userId,
          eventKey: `dispute-proposal:${dispute.id}:${versionNo}`,
          title: "客服提出了调解方案",
          body: `方案 V${versionNo}：赔付 ¥${(approved / 100).toFixed(2)}、退还押金 ¥${((reserved - approved) / 100).toFixed(2)}。需要双方明确接受同一版本。`,
          targetPath: userId === order.owner_id ? "/me/lending" : "/me/borrowing",
        });
      }
      await writeOrderEvent(client, {
        orderId: order.id,
        eventKey: `dispute-staff-proposal:${dispute.id}:${versionNo}`,
        fromState: dispute.state,
        toState: "NEGOTIATING",
        eventType: "DISPUTE_STAFF_MEDIATION",
        actorType: "STAFF",
        actorId: input.staffId,
        reason: input.body.rationale,
      });
      await writeAudit(
        {
          actorId: input.staffId,
          actorType: "STAFF",
          action: "DISPUTE_STAFF_MEDIATION",
          resourceType: "dispute",
          resourceId: dispute.id,
          reason: input.body.rationale,
          requestId: input.requestId,
        },
        client,
      );
      return { decision: "MEDIATION_PROPOSED", versionNo, orderId: order.id } as const;
    }

    // 不支持或退回协商：释放保留，押金回到可退状态。
    await client.query(
      `UPDATE disputes SET state='RESOLVED', resolution=$2, reserved_deposit_fen=0, version=version+1 WHERE id=$1`,
      [dispute.id, input.body.decision],
    );
    await client.query(
      `UPDATE scheduled_jobs SET state='DONE' WHERE job_key=$1`,
      [`dispute-deadline:${dispute.id}`],
    );
    await writeOrderEvent(client, {
      orderId: order.id,
      eventKey: `dispute-resolved:${dispute.id}`,
      fromState: dispute.state,
      toState: "RESOLVED",
      eventType: input.body.decision === "REJECT_CLAIM" ? "DISPUTE_REJECTED_BY_STAFF" : "DISPUTE_RETURNED_TO_PARTIES",
      actorType: "STAFF",
      actorId: input.staffId,
      reason: input.body.rationale,
    });
    for (const userId of [order.owner_id, order.borrower_id]) {
      await notify(client, {
        userId,
        eventKey: `dispute-resolved:${dispute.id}`,
        title: input.body.decision === "REJECT_CLAIM" ? "争议处理结果：不支持主张" : "争议已退回双方协商",
        body: `处理依据：${input.body.rationale}`,
        targetPath: userId === order.owner_id ? "/me/lending" : "/me/borrowing",
      });
    }
    await writeAudit(
      {
        actorId: input.staffId,
        actorType: "STAFF",
        action: input.body.decision === "REJECT_CLAIM" ? "DISPUTE_REJECTED" : "DISPUTE_RETURNED",
        resourceType: "dispute",
        resourceId: dispute.id,
        reason: input.body.rationale,
        requestId: input.requestId,
      },
      client,
    );
    return { decision: input.body.decision, orderId: order.id } as const;
  });

  if (prepared.decision !== "MEDIATION_PROPOSED") {
    // 释放保留后，把押金中尚未争议的部分退回借用者。
    await refundRemainingDeposit(prepared.orderId, input.staffId).catch(() => undefined);
  }
  return prepared;
}

/** 争议释放后，把可用押金退还借用者（不覆盖已经退过的部分）。 */
async function refundRemainingDeposit(orderId: string, actorId: string | null): Promise<void> {
  const amount = await withTransaction(async (client) => {
    const deposit = await depositAvailability(client, orderId);
    return deposit.available;
  });
  if (amount <= 0) return;
  await requestRefund({
    orderId,
    reasonCode: "DISPUTE_RELEASED",
    requestedBy: actorId,
    items: [{ componentType: "DEPOSIT", amountFen: amount }],
    purpose: "dispute-released",
  });
}

/* ------------------------------ 法律保全 ------------------------------ */

/**
 * 录入法律保全：只记录依据与范围，**不立即扩大冻结**。
 * 必须由第二位工作人员复核通过后才生效（AC-092）。
 */
export async function recordLegalHold(input: {
  disputeId: string;
  staffId: string;
  body: { reference: string; scope: string; reviewDueAt: string };
  now?: Date;
  requestId?: string;
}) {
  const now = input.now ?? new Date();
  const reviewDueAt = new Date(input.body.reviewDueAt);
  if (reviewDueAt.getTime() <= now.getTime()) {
    throw new AppError("VALIDATION_FAILED", { fieldErrors: { reviewDueAt: "复审时间必须晚于当前时间。" } });
  }
  return withTransaction(async (client) => {
    const dispute = await lockDispute(client, input.disputeId);
    if (["RESOLVED", "REFUNDING"].includes(dispute.state)) {
      throw new AppError("ORDER_STATE_CONFLICT", { message: "争议已结案，不能新增保全。" });
    }
    if (dispute.legal_hold_recorded_by && !dispute.legal_hold_reviewed_by) {
      throw new AppError("ORDER_STATE_CONFLICT", { message: "已有待复核的保全记录，先完成复核。" });
    }
    await client.query(
      `UPDATE disputes SET legal_hold_ref=$2, legal_hold_scope=$3, legal_hold_recorded_by=$4,
         legal_hold_reviewed_by=NULL, legal_hold_reviewed_at=NULL, legal_hold_review_due_at=$5, version=version+1
       WHERE id=$1`,
      [dispute.id, input.body.reference, input.body.scope, input.staffId, reviewDueAt.toISOString()],
    );
    await client.query(`UPDATE scheduled_jobs SET due_at=$3 WHERE job_key=$1 AND resource_id=$2 AND state='PENDING'`, [
      `dispute-legal-hold-review:${dispute.id}`,
      dispute.id,
      reviewDueAt.toISOString(),
    ]);
    await notify(client, {
      userId: dispute.opened_by,
      eventKey: `dispute-legal-hold-recorded:${dispute.id}:${now.getTime()}`,
      title: "争议收到保全申请，等待复核",
      body: "平台已记录一份外部处理依据，需要第二人复核后才会延长保留。未通过复核前按普通 14 天规则处理。",
      targetPath: "/me/borrowing",
    });
    await writeAudit(
      {
        actorId: input.staffId,
        actorType: "STAFF",
        action: "DISPUTE_LEGAL_HOLD_RECORDED",
        resourceType: "dispute",
        resourceId: dispute.id,
        reason: input.body.reference,
        requestId: input.requestId,
      },
      client,
    );
    return { state: "PENDING_REVIEW", reviewDueAt: reviewDueAt.toISOString() };
  });
}

/**
 * 第二人复核。录入人不能自己复核；复核通过才进入 EXTERNAL_HOLD 并延长保留。
 */
export async function reviewLegalHold(input: {
  disputeId: string;
  staffId: string;
  body: { decision: "APPROVE" | "REJECT"; note?: string };
  now?: Date;
  requestId?: string;
}) {
  const now = input.now ?? new Date();
  return withTransaction(async (client) => {
    const dispute = await lockDispute(client, input.disputeId);
    if (!dispute.legal_hold_recorded_by) {
      throw new AppError("ORDER_STATE_CONFLICT", { message: "还没有待复核的保全记录。" });
    }
    if (dispute.legal_hold_recorded_by === input.staffId) {
      throw new AppError("FORBIDDEN", { message: "法律保全必须由另一位工作人员复核，录入人不能自己确认。" });
    }
    if (dispute.legal_hold_reviewed_by) {
      throw new AppError("ORDER_STATE_CONFLICT", { message: "这条保全已经复核过。" });
    }
    const reviewDueAt = dispute.legal_hold_review_due_at ?? dispute.review_due_at;
    if (input.body.decision === "APPROVE") {
      if (!reviewDueAt || new Date(reviewDueAt).getTime() <= now.getTime()) {
        throw new AppError("VALIDATION_FAILED", { message: "复审时间已过，请重新录入保全并给出新的复审日期。" });
      }
      const order = await lockOrder(client, dispute.order_id);
      await client.query(
        `UPDATE disputes SET state='EXTERNAL_HOLD', legal_hold_reviewed_by=$2, legal_hold_reviewed_at=$3,
           review_due_at=$4, version=version+1 WHERE id=$1`,
        [dispute.id, input.staffId, now.toISOString(), reviewDueAt],
      );
      await client.query(
        `INSERT INTO scheduled_jobs (job_key, job_type, resource_id, due_at, payload)
         VALUES ($1,'DISPUTE_LEGAL_HOLD_REVIEW',$2,$3,$4) ON CONFLICT (job_key) DO UPDATE SET due_at=EXCLUDED.due_at, state='PENDING'`,
        [`dispute-legal-hold-review:${dispute.id}`, dispute.id, reviewDueAt, JSON.stringify({ disputeId: dispute.id })],
      );
      await writeOrderEvent(client, {
        orderId: order.id,
        eventKey: `dispute-legal-hold-approved:${dispute.id}:${now.getTime()}`,
        fromState: dispute.state,
        toState: "EXTERNAL_HOLD",
        eventType: "DISPUTE_LEGAL_HOLD_APPROVED",
        actorType: "STAFF",
        actorId: input.staffId,
        reason: dispute.legal_hold_ref,
      });
      await writeAudit(
        {
          actorId: input.staffId,
          actorType: "STAFF",
          action: "DISPUTE_LEGAL_HOLD_APPROVED",
          resourceType: "dispute",
          resourceId: dispute.id,
          reason: dispute.legal_hold_ref ?? undefined,
          requestId: input.requestId,
        },
        client,
      );
      return { state: "EXTERNAL_HOLD", reviewDueAt: new Date(reviewDueAt).toISOString() };
    }

    // 复核驳回：清空保全，回到原状态，按普通规则继续。
    await client.query(
      `UPDATE disputes SET legal_hold_ref=NULL, legal_hold_scope=NULL, legal_hold_recorded_by=NULL,
         legal_hold_reviewed_by=$2, legal_hold_reviewed_at=$3, legal_hold_review_due_at=NULL, version=version+1,
         state=CASE WHEN state='EXTERNAL_HOLD' THEN 'NEGOTIATING' ELSE state END
       WHERE id=$1`,
      [dispute.id, input.staffId, now.toISOString()],
    );
    await client.query(`UPDATE scheduled_jobs SET state='DONE' WHERE job_key=$1`, [`dispute-legal-hold-review:${dispute.id}`]);
    await writeAudit(
      {
        actorId: input.staffId,
        actorType: "STAFF",
        action: "DISPUTE_LEGAL_HOLD_REJECTED",
        resourceType: "dispute",
        resourceId: dispute.id,
        reason: input.body.note,
        requestId: input.requestId,
      },
      client,
    );
    return { state: dispute.state === "EXTERNAL_HOLD" ? "NEGOTIATING" : dispute.state };
  });
}

/**
 * 保全申请记录后逾期未复核：自动失效（不进入 EXTERNAL_HOLD，记录留在审计中）。
 * 到期未复审不能无限冻结；争议按普通 14 天规则继续处理（AC-092）。
 */
export async function lapseExpiredLegalHolds(now: Date = new Date()): Promise<number> {
  const rows = await query<{ id: string }>(
    `SELECT id FROM disputes
     WHERE legal_hold_recorded_by IS NOT NULL AND legal_hold_reviewed_by IS NULL
       AND legal_hold_review_due_at IS NOT NULL AND legal_hold_review_due_at <= $1
       AND state NOT IN ('RESOLVED','REFUNDING','EXTERNAL_HOLD')
     ORDER BY legal_hold_review_due_at LIMIT 50`,
    [now.toISOString()],
  );
  let count = 0;
  for (const row of rows.rows) {
    await withTransaction(async (client) => {
      const dispute = await lockDispute(client, row.id);
      if (!dispute.legal_hold_recorded_by || dispute.legal_hold_reviewed_by) return;
      if (["RESOLVED", "REFUNDING", "EXTERNAL_HOLD"].includes(dispute.state)) return;
      if (!dispute.legal_hold_review_due_at || new Date(dispute.legal_hold_review_due_at).getTime() > now.getTime()) return;
      const lapseRef = dispute.legal_hold_ref;
      await client.query(
        `UPDATE disputes SET legal_hold_ref=NULL, legal_hold_scope=NULL, legal_hold_recorded_by=NULL,
           legal_hold_review_due_at=NULL, version=version+1 WHERE id=$1`,
        [dispute.id],
      );
      await client.query(
        `UPDATE scheduled_jobs SET state='DONE' WHERE job_key=$1 AND state IN ('PENDING','RUNNING')`,
        [`dispute-legal-hold-review:${dispute.id}`],
      );
      await writeAudit(
        {
          actorId: null,
          actorType: "SYSTEM",
          action: "DISPUTE_LEGAL_HOLD_EXPIRED_UNREVIEWED",
          resourceType: "dispute",
          resourceId: dispute.id,
          reason: lapseRef ?? undefined,
        },
        client,
      );
      count += 1;
    });
  }
  return count;
}

/* ------------------------------ 14 天规则 ------------------------------ */

/**
 * 争议到期任务：无协议、无有效法律保全 → 保留押金退回（AC-091）。
 * 法律保全到期未复审时自动失效，同样不能无限冻结。
 */
export async function runDisputeDeadlines(now: Date = new Date()): Promise<number> {
  let processed = 0;
  // 1) 保全到期但未复审：失效。
  const expiredHolds = await query<{ id: string; order_id: string }>(
    `SELECT id, order_id FROM disputes
     WHERE state='EXTERNAL_HOLD' AND review_due_at IS NOT NULL AND review_due_at <= $1
     LIMIT 50`,
    [now],
  );
  for (const row of expiredHolds.rows) {
    await withTransaction(async (client) => {
      const dispute = await lockDispute(client, row.id);
      if (dispute.state !== "EXTERNAL_HOLD") return;
      await client.query(
        `UPDATE disputes SET state='NEGOTIATING', legal_hold_ref=NULL, legal_hold_scope=NULL,
           legal_hold_review_due_at=NULL, version=version+1 WHERE id=$1`,
        [dispute.id],
      );
      await client.query(`UPDATE scheduled_jobs SET state='DONE' WHERE job_key=$1`, [`dispute-legal-hold-review:${dispute.id}`]);
      await writeAudit({
        actorId: null,
        actorType: "SYSTEM",
        action: "DISPUTE_LEGAL_HOLD_EXPIRED",
        resourceType: "dispute",
        resourceId: dispute.id,
      });
    });
  }

  // 2) 争议到期：无协议且无有效保全 → 释放保留并退押金。
  const due = await query<{ id: string; order_id: string }>(
    `SELECT id, order_id FROM disputes
     WHERE state IN ('OPEN','NEGOTIATING') AND resolution_due_at <= $1
     ORDER BY resolution_due_at LIMIT 50`,
    [now],
  );
  for (const row of due.rows) {
    const released = await withTransaction(async (client) => {
      const dispute = await lockDispute(client, row.id);
      if (!["OPEN", "NEGOTIATING"].includes(dispute.state)) return null;
      if (dispute.state === "EXTERNAL_HOLD") return null;
      const order = await lockOrder(client, dispute.order_id);
      await client.query(
        `UPDATE disputes SET state='RESOLVED', resolution='DEADLINE_RELEASED', reserved_deposit_fen=0, version=version+1 WHERE id=$1`,
        [dispute.id],
      );
      await client.query(`UPDATE scheduled_jobs SET state='DONE' WHERE job_key=$1`, [`dispute-deadline:${dispute.id}`]);
      await writeOrderEvent(client, {
        orderId: order.id,
        eventKey: `dispute-deadline-released:${dispute.id}`,
        fromState: order.state,
        toState: order.state,
        eventType: "DISPUTE_DEADLINE_RELEASED",
        actorType: "SYSTEM",
        reason: "NO_AGREEMENT_14_DAYS",
      });
      for (const userId of [order.owner_id, order.borrower_id]) {
        await notify(client, {
          userId,
          eventKey: `dispute-deadline-released:${dispute.id}`,
          title: "争议已到期，保留押金按规则退回",
          body: "14 天内没有达成一致且没有有效法律保全，争议保留已释放，押金将退回借用者。双方仍可依法另行处理。",
          targetPath: userId === order.owner_id ? "/me/lending" : "/me/borrowing",
        });
      }
      await writeAudit({
        actorId: null,
        actorType: "SYSTEM",
        action: "DISPUTE_DEADLINE_RELEASED",
        resourceType: "dispute",
        resourceId: dispute.id,
      });
      return order.id;
    });
    if (!released) continue;
    processed += 1;
    await refundRemainingDeposit(released, null).catch(() => undefined);
    await withTransaction(async (client) => {
      await maybeCloseFinances(client, released);
    });
  }
  return processed;
}

/* ------------------------------ 质量责任 ------------------------------ */

/**
 * 质量问题核验结论（BR-06 / AC-083）。
 * - OWNER_RESPONSIBLE：免收并退全部清洗费，且未结算的清洗款不能分配给衣主。
 * - NOT_OWNER_RESPONSIBLE：恢复普通清洗流程。
 * - NEEDS_MORE_EVIDENCE：保持暂停结算；收回后 7 天仍未结论则按有利于借用者默认免收。
 */
export async function resolveQualityCase(input: {
  orderId: string;
  staffId: string;
  body: { resolution: "OWNER_RESPONSIBLE" | "NOT_OWNER_RESPONSIBLE" | "NEEDS_MORE_EVIDENCE"; waiveCleaningFen: boolean; rationale: string; evidenceAssetIds: string[] };
  now?: Date;
  requestId?: string;
}) {
  const now = input.now ?? new Date();
  const prepared = await withTransaction(async (client) => {
    const order = await lockOrder(client, input.orderId);
    if (!["IN_USE", "RETURNING", "INSPECTING", "CLEANING", "COMPLETED"].includes(order.state)) {
      throw new AppError("ORDER_STATE_CONFLICT", { message: "当前订单阶段不能做质量责任核验。" });
    }
    const evidence = await assertEvidenceAssets(client, input.staffId, input.body.evidenceAssetIds);
    const priorRefund = await client.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM refunds r WHERE r.order_id=$1 AND r.reason_code='QUALITY_WAIVED'`,
      [order.id],
    );
    await client.query(
      `UPDATE orders SET quality_case_state=$2, quality_case_resolution=$3, quality_case_resolved_by=$4, quality_case_resolved_at=$5,
         version=version+1 WHERE id=$1`,
      [order.id, input.body.resolution === "NEEDS_MORE_EVIDENCE" ? "PENDING_REVIEW" : "RESOLVED", input.body.resolution, input.staffId, now.toISOString()],
    );
    await client.query(
      `INSERT INTO dispute_evidence (dispute_id, submitted_by, asset_ids, statement)
       SELECT d.id, $2, $3, $4 FROM disputes d WHERE d.order_id=$1 AND d.state IN ('OPEN','NEGOTIATING')
       LIMIT 1`,
      [order.id, input.staffId, evidence, `质量核验：${input.body.rationale}`],
    ).catch(() => undefined);
    await writeOrderEvent(client, {
      orderId: order.id,
      eventKey: `quality-case:${order.id}:${now.getTime()}`,
      fromState: order.state,
      toState: order.state,
      eventType: "QUALITY_CASE_RESOLVED",
      actorType: "STAFF",
      actorId: input.staffId,
      reason: `${input.body.resolution};waive=${input.body.waiveCleaningFen}`,
    });
    await writeAudit(
      {
        actorId: input.staffId,
        actorType: "STAFF",
        action: "QUALITY_CASE_RESOLVED",
        resourceType: "order",
        resourceId: order.id,
        reason: input.body.rationale,
        requestId: input.requestId,
      },
      client,
    );
    await client.query(`UPDATE operational_cases SET state='RESOLVED', resolution=$2, resolved_at=$3 WHERE resource_type='order' AND resource_id=$1 AND type='QUALITY_ISSUE_REPORTED' AND state IN ('OPEN','ASSIGNED')`, [
      order.id,
      input.body.resolution,
      now.toISOString(),
    ]);
    return { order, alreadyWaived: Number(priorRefund.rows[0]!.n) > 0 };
  });

  let refundFen = 0;
  if (input.body.resolution === "OWNER_RESPONSIBLE" || input.body.waiveCleaningFen) {
    if (input.body.resolution !== "OWNER_RESPONSIBLE") {
      throw new AppError("VALIDATION_FAILED", { fieldErrors: { waiveCleaningFen: "免收清洗费只能与“衣主责任”结论一起使用。" } });
    }
    const cleaningReceived = await query<{ received: string }>(
      `SELECT COALESCE(sum(fc.received_fen),0)::text AS received FROM fund_components fc
       JOIN payments p ON p.id=fc.payment_id WHERE p.order_id=$1 AND p.state='PAID' AND fc.component_type='CLEANING'`,
      [prepared.order.id],
    );
    const alreadyAllocated = await query<{ allocated: string }>(
      `SELECT COALESCE(sum(fa.amount_fen),0)::text AS allocated FROM fund_allocations fa
       JOIN fund_components fc ON fc.id=fa.component_id
       JOIN payments p ON p.id=fc.payment_id
       WHERE p.order_id=$1 AND fc.component_type='CLEANING' AND fa.kind='CLEANING_SETTLEMENT' AND fa.state IN ('RESERVED','IN_FLIGHT','SUCCEEDED')`,
      [prepared.order.id],
    );
    const settledFen = Number(alreadyAllocated.rows[0]!.allocated);
    const receivedFen = Number(cleaningReceived.rows[0]!.received);
    if (receivedFen <= 0) {
      // 免押/零清洗费订单没有可退清洗款；仍记录免收结论，不凭空造退款（AC-084 同类）。
      return { resolution: input.body.resolution, refundFen: 0, note: "该订单没有清洗费实收，无需退款。" };
    }
    if (settledFen >= receivedFen) {
      throw new AppError("ORDER_STATE_CONFLICT", {
        message: "清洗费已经结算，不能自动从衣主账户追回；请转客服协商处理。",
      });
    }
    if (!prepared.alreadyWaived) {
      refundFen = receivedFen - settledFen;
      await requestRefund({
        orderId: prepared.order.id,
        reasonCode: "QUALITY_WAIVED",
        requestedBy: input.staffId,
        items: [{ componentType: "CLEANING", amountFen: refundFen }],
        purpose: "quality-waived",
      });
      // 未结算的清洗凭证作废，避免之后再次结算。
      await query(
        `UPDATE cleaning_records SET state='EXPIRED', note=COALESCE(note,'') || ' / 质量问题免收清洗费'
         WHERE order_id=$1 AND state IN ('PENDING','REJECTED')`,
        [prepared.order.id],
      );
      await query(
        `INSERT INTO operational_cases (type, resource_type, resource_id, priority, resolution)
         VALUES ('CLEANING_WAIVED','order',$1,30,'QUALITY_OWNER_RESPONSIBLE')`,
        [prepared.order.id],
      );
    }
  }
  return { resolution: input.body.resolution, refundFen };
}

/** 收回后 7 天仍未作结论的质量问题：按有利于借用者默认免收清洗费（BR-06）。 */
export async function runQualityCaseDeadlines(now: Date = new Date()): Promise<number> {
  const due = await query<{ id: string }>(
    `SELECT o.id FROM orders o
     JOIN inspections i ON i.order_id = o.id
     WHERE o.quality_case_state='PENDING_REVIEW'
       AND i.return_received_at IS NOT NULL
       AND i.return_received_at + interval '7 days' <= $1
     LIMIT 50`,
    [now],
  );
  let processed = 0;
  for (const row of due.rows) {
    const staff = await query<{ id: string }>(
      `SELECT u.id FROM users u JOIN staff_roles sr ON sr.user_id=u.id WHERE sr.role IN ('SUPPORT','SUPER_ADMIN') ORDER BY u.id LIMIT 1`,
    );
    const staffId = staff.rows[0]?.id;
    if (!staffId) break;
    await withTransaction(async (client) => {
      const order = await lockOrder(client, row.id);
      if (order.state === "COMPLETED" || order.state === "CANCELLED") return;
      await client.query(
        `UPDATE orders SET quality_case_state='RESOLVED', quality_case_resolution='OWNER_RESPONSIBLE',
           quality_case_resolved_at=$2, version=version+1 WHERE id=$1 AND quality_case_state='PENDING_REVIEW'`,
        [order.id, now.toISOString()],
      );
      await writeAudit({
        actorId: null,
        actorType: "SYSTEM",
        action: "QUALITY_CASE_DEFAULTED",
        resourceType: "order",
        resourceId: order.id,
        reason: "NO_DECISION_IN_7_DAYS",
      });
    });
    const cleaning = await query<{ received: string }>(
      `SELECT COALESCE(sum(fc.received_fen),0)::text AS received FROM fund_components fc
       JOIN payments p ON p.id=fc.payment_id WHERE p.order_id=$1 AND p.state='PAID' AND fc.component_type='CLEANING'`,
      [row.id],
    );
    const amount = Number(cleaning.rows[0]?.received ?? 0);
    if (amount > 0) {
      await requestRefund({
        orderId: row.id,
        reasonCode: "QUALITY_WAIVED",
        items: [{ componentType: "CLEANING", amountFen: amount }],
        purpose: "quality-waived",
      }).catch(() => undefined);
    }
    processed += 1;
  }
  return processed;
}

/* ------------------------------ 终止履约（遗失/报废） ------------------------------ */

/**
 * 核验后终止实物履约：实物 RETIRED、订单 COMPLETED、释放未来区间，
 * 但不自动处理未来订单，也不虚构赔付（AC-084）。
 */
export async function terminateFulfillment(input: {
  orderId: string;
  staffId: string;
  body: { reason: string; evidenceAssetIds: string[]; retireDress: true };
  now?: Date;
  requestId?: string;
}) {
  const now = input.now ?? new Date();
  return withTransaction(async (client) => {
    const order = await lockOrder(client, input.orderId);
    if (["COMPLETED", "CANCELLED", "EXPIRED", "REJECTED"].includes(order.state)) {
      throw new AppError("ORDER_STATE_CONFLICT", { message: "订单已经结束，无需终止履约。" });
    }
    const evidence = await assertEvidenceAssets(client, input.staffId, input.body.evidenceAssetIds);
    await client.query(`UPDATE dresses SET physical_state='RETIRED', version=version+1 WHERE id=$1`, [order.dress_id]);
    await client.query(
      `UPDATE orders SET state='COMPLETED', fulfilled_at=$2, version=version+1 WHERE id=$1`,
      [order.id, now.toISOString()],
    );
    await client.query(`UPDATE reservations SET state='RELEASED', released_at=$2 WHERE order_id=$1 AND state IN ('HOLD','CONFIRMED','ACTIVE','RELEASE_PENDING')`, [
      order.id,
      now.toISOString(),
    ]);
    await writeOrderEvent(client, {
      orderId: order.id,
      eventKey: `fulfillment-terminated:${order.id}`,
      fromState: order.state,
      toState: "COMPLETED",
      eventType: "FULFILLMENT_TERMINATED",
      actorType: "STAFF",
      actorId: input.staffId,
      reason: input.body.reason,
    });
    await client.query(
      `INSERT INTO operational_cases (type, resource_type, resource_id, priority, due_at, resolution)
       VALUES ('FULFILLMENT_TERMINATED','order',$1,10,$2,$3)`,
      [order.id, addHours(now, 24).toISOString(), input.body.reason],
    );
    for (const userId of [order.owner_id, order.borrower_id]) {
      await notify(client, {
        userId,
        eventKey: `fulfillment-terminated:${order.id}`,
        title: "这笔订单已终止实物履约",
        body: "经核验，礼服无法继续归还或使用。资金争议会单独处理；未来订单需要逐单安排，不会自动恢复发货。",
        targetPath: userId === order.owner_id ? "/me/lending" : "/me/borrowing",
      });
    }
    await writeAudit(
      {
        actorId: input.staffId,
        actorType: "STAFF",
        action: "FULFILLMENT_TERMINATED",
        resourceType: "order",
        resourceId: order.id,
        reason: input.body.reason,
        requestId: input.requestId,
      },
      client,
    );
    return { state: "COMPLETED", dressRetired: true, evidenceCount: evidence.length };
  });
}

/* ------------------------------ 查询 ------------------------------ */

/** 运营争议队列：按到期时间排序，便于在 14 天前介入。 */
export async function listOpenDisputes(limit = 50) {
  const rows = await query<{
    id: string;
    order_id: string;
    order_no: string;
    type: string;
    state: string;
    requested_fen: string;
    reserved_deposit_fen: string;
    opened_at: Date;
    resolution_due_at: Date;
    owner_nickname: string | null;
    borrower_nickname: string | null;
    legal_hold_ref: string | null;
    proposal_count: string;
  }>(
    `SELECT d.id, d.order_id, o.order_no, d.type, d.state, d.requested_fen, d.reserved_deposit_fen,
            d.opened_at, d.resolution_due_at, d.legal_hold_ref,
            owner.nickname AS owner_nickname, borrower.nickname AS borrower_nickname,
            (SELECT count(*)::text FROM dispute_proposals dp WHERE dp.dispute_id = d.id) AS proposal_count
     FROM disputes d
     JOIN orders o ON o.id = d.order_id
     JOIN users owner ON owner.id = o.owner_id
     JOIN users borrower ON borrower.id = o.borrower_id
     WHERE d.state IN ('OPEN','NEGOTIATING','EXTERNAL_HOLD','AGREED','REFUNDING')
     ORDER BY d.resolution_due_at
     LIMIT $1`,
    [limit],
  );
  const now = Date.now();
  return rows.rows.map((row) => ({
    id: row.id,
    orderId: row.order_id,
    orderNo: row.order_no,
    type: row.type,
    state: row.state,
    requestedFen: Number(row.requested_fen),
    reservedFen: Number(row.reserved_deposit_fen),
    openedAt: new Date(row.opened_at).toISOString(),
    resolutionDueAt: new Date(row.resolution_due_at).toISOString(),
    hoursLeft: Math.round((new Date(row.resolution_due_at).getTime() - now) / 3600_000),
    ownerNickname: row.owner_nickname,
    borrowerNickname: row.borrower_nickname,
    legalHoldReference: row.legal_hold_ref,
    proposalCount: Number(row.proposal_count),
  }));
}

function toDisputeView(row: DisputeRow) {
  const reserved = Number(row.reserved_deposit_fen);
  return {
    id: row.id,
    orderId: row.order_id,
    type: row.type,
    state: row.state,
    requestedFen: Number(row.requested_fen),
    reservedFen: reserved,
    openedAt: new Date(row.opened_at).toISOString(),
    resolutionDueAt: new Date(row.resolution_due_at).toISOString(),
    resolution: row.resolution,
    legalHold: row.legal_hold_ref
      ? {
          reference: row.legal_hold_ref,
          scope: row.legal_hold_scope,
          reviewDueAt: row.legal_hold_review_due_at ? new Date(row.legal_hold_review_due_at).toISOString() : null,
          reviewed: !!row.legal_hold_reviewed_by,
        }
      : null,
    version: Number(row.version),
  };
}

/**
 * 争议详情：参与者与客服可见；证据只返回本人可读的资产 ID（AC-094）。
 * 不返回他人上传图片的原始地址，前端按资产 ID 走鉴权下载。
 */
export async function getDisputeForOrder(orderId: string, viewerId: string, staff: boolean) {
  const order = await query<{ id: string; borrower_id: string; owner_id: string }>(
    `SELECT id, borrower_id, owner_id FROM orders WHERE id=$1`,
    [orderId],
  );
  const orderRow = order.rows[0];
  if (!orderRow) throw new AppError("RESOURCE_NOT_FOUND");
  if (!staff && orderRow.borrower_id !== viewerId && orderRow.owner_id !== viewerId) throw new AppError("RESOURCE_NOT_FOUND");
  const dispute = await query<DisputeRow>(
    `SELECT ${DISPUTE_COLUMNS} FROM disputes WHERE order_id=$1 ORDER BY opened_at DESC LIMIT 1`,
    [orderId],
  );
  const row = dispute.rows[0];
  if (!row) return { dispute: null, proposals: [], evidence: [] };
  const proposals = await query<{
    version_no: number;
    compensation_fen: string;
    refund_fen: string;
    rationale: string | null;
    proposed_by_role: string | null;
    borrower_accepted_at: Date | null;
    owner_accepted_at: Date | null;
    superseded_at: Date | null;
    created_at: Date;
  }>(
    `SELECT version_no, compensation_fen, refund_fen, rationale, proposed_by_role, borrower_accepted_at, owner_accepted_at, superseded_at, created_at
     FROM dispute_proposals WHERE dispute_id=$1 ORDER BY version_no DESC`,
    [row.id],
  );
  const evidence = await query<{ id: string; submitted_by: string; asset_ids: string[]; statement: string | null; created_at: Date }>(
    `SELECT id, submitted_by, asset_ids, statement, created_at FROM dispute_evidence WHERE dispute_id=$1 ORDER BY created_at`,
    [row.id],
  );
  const roleOf = (userId: string) => (userId === orderRow.owner_id ? "OWNER" : userId === orderRow.borrower_id ? "BORROWER" : "STAFF");
  return {
    dispute: toDisputeView(row),
    proposals: proposals.rows.map((proposal) => ({
      version: proposal.version_no,
      compensationFen: Number(proposal.compensation_fen),
      refundFen: Number(proposal.refund_fen),
      rationale: proposal.rationale,
      proposedByRole: proposal.proposed_by_role,
      borrowerAcceptedAt: proposal.borrower_accepted_at ? new Date(proposal.borrower_accepted_at).toISOString() : null,
      ownerAcceptedAt: proposal.owner_accepted_at ? new Date(proposal.owner_accepted_at).toISOString() : null,
      superseded: !!proposal.superseded_at,
      createdAt: new Date(proposal.created_at).toISOString(),
    })),
    evidence: evidence.rows.map((item) => ({
      id: item.id,
      submittedByRole: roleOf(item.submitted_by),
      // 只给本人自己的图片发直接可读 ID；对方的只保留数量，需走客服核验（AC-094）。
      assetIds: staff || item.submitted_by === viewerId ? item.asset_ids : [],
      assetCount: item.asset_ids.length,
      statement: staff || item.submitted_by === viewerId ? item.statement : null,
      createdAt: new Date(item.created_at).toISOString(),
    })),
  };
}
