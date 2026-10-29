import type { PoolClient } from "pg";
import { query, withTransaction } from "../db/client.ts";
import { AppError } from "../http/errors.ts";
import type { StaffRole } from "../../../shared/enums.ts";
import { decryptPhone } from "../crypto/keys.ts";
import { maskPhone, userRoles } from "./account.ts";
import { writeAudit } from "./audit.ts";
import { isoDate } from "../util/time.ts";

/**
 * 运营工作台（T-13）：待办聚合、订单查询、案件、用户限制视图、审计查询、精选配置。
 *
 * 脱敏原则（AC-103）：手机号默认脱敏；财务默认不看完整地址；敏感读取一律留下审计。
 * 待办按“风险等级 + 截止时间”排序，不同角色只看到各自职责范围。
 */

export type Risk = "HIGH" | "MEDIUM" | "LOW";

export interface TodoItem {
  key: string;
  type: string;
  title: string;
  detail: string;
  risk: Risk;
  dueAt: string | null;
  href: string;
}

export interface TodoSection {
  key: string;
  label: string;
  count: number;
  items: TodoItem[];
}

const RISK_WEIGHT: Record<Risk, number> = { HIGH: 0, MEDIUM: 1, LOW: 2 };

function sortItems(items: TodoItem[]): TodoItem[] {
  return items.sort((a, b) => {
    const risk = RISK_WEIGHT[a.risk] - RISK_WEIGHT[b.risk];
    if (risk !== 0) return risk;
    if (a.dueAt && b.dueAt) return a.dueAt < b.dueAt ? -1 : a.dueAt > b.dueAt ? 1 : 0;
    if (a.dueAt) return -1;
    if (b.dueAt) return 1;
    return a.key < b.key ? -1 : 1;
  });
}

function hasRole(roles: StaffRole[], role: StaffRole): boolean {
  return roles.includes(role) || roles.includes("SUPER_ADMIN");
}

/** 待办首页：按角色拼接各队列；每节最多 20 条，另附总数。 */
export async function getAdminDashboard(roles: StaffRole[], now: Date = new Date()): Promise<{
  generatedAt: string;
  sections: TodoSection[];
}> {
  const sections: TodoSection[] = [];
  const nowIso = now.toISOString();
  const in3Days = new Date(now.getTime() + 3 * 86_400_000).toISOString();
  const in1Day = new Date(now.getTime() + 86_400_000).toISOString();
  const today = isoDate(now);

  if (hasRole(roles, "REVIEWER")) {
    const revisions = await query<{ id: string; title: string | null; submitted_at: Date }>(
      `SELECT r.id, r.title, r.submitted_at FROM dress_revisions r
       JOIN dresses d ON d.id=r.dress_id
       WHERE r.review_state='PENDING' AND d.archived_at IS NULL
       ORDER BY r.submitted_at ASC LIMIT 20`,
      [],
    );
    const items = revisions.rows.map((row) => {
      const ageHours = (now.getTime() - new Date(row.submitted_at).getTime()) / 3_600_000;
      return {
        key: `revision:${row.id}`,
        type: "DRESS_REVIEW",
        title: `礼服待审核：${row.title ?? "未命名"}`,
        detail: `提交于 ${new Date(row.submitted_at).toISOString().slice(0, 16).replace("T", " ")} UTC`,
        risk: (ageHours > 24 ? "HIGH" : "MEDIUM") as Risk,
        dueAt: null,
        href: "/admin/reviews",
      };
    });
    sections.push({ key: "dress_reviews", label: "待审核礼服", count: revisions.rowCount ?? items.length, items: sortItems(items) });

    const cleaning = await query<{ id: string; order_no: string; submitted_at: Date; actual_fen: string | null }>(
      `SELECT c.id, o.order_no, c.created_at AS submitted_at, c.actual_fen
       FROM cleaning_records c JOIN orders o ON o.id=c.order_id
       WHERE c.state='PENDING' ORDER BY c.created_at ASC LIMIT 20`,
      [],
    );
    const cleaningItems = cleaning.rows.map((row) => {
      const ageHours = (now.getTime() - new Date(row.submitted_at).getTime()) / 3_600_000;
      return {
        key: `cleaning:${row.id}`,
        type: "CLEANING_REVIEW",
        title: `清洗凭证待核验：${row.order_no}`,
        detail: `申报 ¥${((Number(row.actual_fen ?? 0)) / 100).toFixed(2)}`,
        risk: (ageHours > 48 ? "HIGH" : "MEDIUM") as Risk,
        dueAt: null,
        href: "/admin/support?tab=cleaning",
      };
    });
    sections.push({ key: "cleaning_reviews", label: "清洗凭证", count: cleaning.rowCount ?? cleaningItems.length, items: sortItems(cleaningItems) });
  }

  if (hasRole(roles, "SUPPORT")) {
    const disputes = await query<{ id: string; type: string; state: string; resolution_due_at: Date; order_no: string; requested_fen: string }>(
      `SELECT d.id, d.type, d.state, d.resolution_due_at, o.order_no, d.requested_fen
       FROM disputes d JOIN orders o ON o.id=d.order_id
       WHERE d.state IN ('OPEN','NEGOTIATING','AGREED','REFUNDING') AND d.legal_hold_ref IS NULL
       ORDER BY d.resolution_due_at ASC LIMIT 20`,
      [],
    );
    const disputeItems = disputes.rows.map((row) => {
      const due = new Date(row.resolution_due_at);
      const risk: Risk = due.getTime() <= now.getTime() ? "HIGH" : due.toISOString() <= in3Days ? "HIGH" : "MEDIUM";
      return {
        key: `dispute:${row.id}`,
        type: "DISPUTE",
        title: `${row.state === "AGREED" ? "争议待执行" : "争议协商中"}：${row.order_no}`,
        detail: `主张 ¥${(Number(row.requested_fen) / 100).toFixed(2)}`,
        risk,
        dueAt: due.toISOString(),
        href: "/admin/support?tab=disputes",
      };
    });
    sections.push({ key: "disputes", label: "争议（含 14 天临期）", count: disputes.rowCount ?? disputeItems.length, items: sortItems(disputeItems) });

    const returns = await query<{ id: string; order_no: string; expected_return_at: string }>(
      `SELECT o.id, o.order_no, o.expected_return_at FROM orders o
       WHERE o.state='RETURNING'
         AND NOT EXISTS (
           SELECT 1 FROM handover_events h WHERE h.order_id=o.id AND h.direction='RETURN'
             AND (h.counterpart_confirmed_at IS NOT NULL OR h.verified_at IS NOT NULL)
         )
       ORDER BY o.expected_return_at ASC LIMIT 20`,
      [],
    );
    const returnItems = returns.rows.map((row) => {
      const expected = dateOnly(row.expected_return_at);
      const overdue = expected != null && expected < today;
      return {
        key: `return-verify:${row.id}`,
        type: "RETURN_VERIFICATION",
        title: `${overdue ? "逾期未核验收回" : "待核验收回"}：${row.order_no}`,
        detail: `预计收回 ${expected ?? "—"}`,
        risk: (overdue ? "HIGH" : "MEDIUM") as Risk,
        dueAt: null,
        href: "/admin/orders",
      };
    });
    sections.push({ key: "return_verification", label: "待验收核验", count: returns.rowCount ?? returnItems.length, items: sortItems(returnItems) });

    const lateDispatch = await query<{ id: string; order_no: string; dispatch_by: string }>(
      `SELECT id, order_no, dispatch_by FROM orders WHERE state='CONFIRMED' AND dispatch_by < $1::date ORDER BY dispatch_by LIMIT 20`,
      [today],
    );
    const dispatchItems = lateDispatch.rows.map((row) => ({
      key: `late-dispatch:${row.id}`,
      type: "LATE_DISPATCH",
      title: `逾期未发出：${row.order_no}`,
      detail: `应发日期 ${dateOnly(row.dispatch_by) ?? "—"}`,
      risk: "HIGH" as Risk,
      dueAt: null,
      href: "/admin/orders",
    }));
    sections.push({ key: "late_dispatch", label: "逾期未发", count: lateDispatch.rowCount ?? dispatchItems.length, items: sortItems(dispatchItems) });

    const lateReturn = await query<{ id: string; order_no: string; return_ship_by: string }>(
      `SELECT id, order_no, return_ship_by FROM orders WHERE state='IN_USE' AND return_ship_by < $1::date ORDER BY return_ship_by LIMIT 20`,
      [today],
    );
    const lateReturnItems = lateReturn.rows.map((row) => ({
      key: `late-return:${row.id}`,
      type: "LATE_RETURN",
      title: `逾期未归还：${row.order_no}`,
      detail: `应寄回日期 ${dateOnly(row.return_ship_by) ?? "—"}`,
      risk: "HIGH" as Risk,
      dueAt: null,
      href: "/admin/orders",
    }));
    sections.push({ key: "late_return", label: "逾期未还", count: lateReturn.rowCount ?? lateReturnItems.length, items: sortItems(lateReturnItems) });

    const reports = await query<{ id: string; reason_code: string; created_at: Date; dress_id: string | null; order_id: string | null }>(
      `SELECT id, reason_code, created_at, dress_id, order_id FROM content_reports
       WHERE state IN ('OPEN','ASSIGNED') ORDER BY created_at ASC LIMIT 20`,
      [],
    );
    const reportItems = reports.rows.map((row) => ({
      key: `report:${row.id}`,
      type: "CONTENT_REPORT",
      title: "待处理举报",
      detail: `${row.reason_code}${row.order_id ? "（订单）" : row.dress_id ? "（礼服）" : ""}`,
      risk: "MEDIUM" as Risk,
      dueAt: null,
      href: "/admin/cases?type=REPORT",
    }));
    sections.push({ key: "reports", label: "举报", count: reports.rowCount ?? reportItems.length, items: sortItems(reportItems) });
  }

  if (hasRole(roles, "FINANCE")) {
    const refunds = await query<{ id: string; order_no: string; state: string; total_fen: string; requested_at: Date; last_error_code: string | null; retry_after: Date | null }>(
      `SELECT r.id, o.order_no, r.state, r.total_fen, r.requested_at, r.last_error_code, r.retry_after
       FROM refunds r JOIN orders o ON o.id=r.order_id
       WHERE r.state IN ('FAILED','UNKNOWN')
       ORDER BY r.requested_at ASC LIMIT 20`,
      [],
    );
    const refundItems = refunds.rows.map((row) => {
      const ageHours = (now.getTime() - new Date(row.requested_at).getTime()) / 3_600_000;
      return {
        key: `refund:${row.id}`,
        type: "REFUND_FAILED",
        title: `${ageHours > 24 ? "退款失败超过 24h" : "退款待重试"}：${row.order_no}`,
        detail: `¥${(Number(row.total_fen) / 100).toFixed(2)}；${row.last_error_code ?? "待重试"}`,
        risk: (ageHours > 24 ? "HIGH" : "MEDIUM") as Risk,
        dueAt: row.retry_after ? new Date(row.retry_after).toISOString() : null,
        href: "/admin/finance?tab=refunds",
      };
    });
    sections.push({ key: "refund_retry", label: "退款失败", count: refunds.rowCount ?? refundItems.length, items: sortItems(refundItems) });

    const settlements = await query<{ id: string; order_no: string; state: string; amount_fen: string; type: string; created_at: Date }>(
      `SELECT s.id, o.order_no, s.state, s.amount_fen, s.type, s.created_at
       FROM settlements s JOIN orders o ON o.id=s.order_id
       WHERE s.state IN ('BLOCKED','FAILED')
       ORDER BY s.created_at ASC LIMIT 20`,
      [],
    );
    const settlementItems = settlements.rows.map((row) => ({
      key: `settlement:${row.id}`,
      type: "SETTLEMENT",
      title: `${row.state === "BLOCKED" ? "结算阻断" : "结算失败"}：${row.order_no}`,
      detail: `${row.type === "CLEANING" ? "清洗结算" : "赔付"} ¥${(Number(row.amount_fen) / 100).toFixed(2)}`,
      risk: "HIGH" as Risk,
      dueAt: null,
      href: "/admin/finance?tab=settlements",
    }));
    sections.push({ key: "settlements", label: "结算阻断", count: settlements.rowCount ?? settlementItems.length, items: sortItems(settlementItems) });

    const reconItems = await query<{ id: string; discrepancy_code: string; expected_fen: string | null; actual_fen: string | null; created_at: Date; provider: string; business_date: string }>(
      `SELECT i.id, i.discrepancy_code, i.expected_fen, i.actual_fen, r.created_at, r.provider, to_char(r.business_date, 'YYYY-MM-DD') AS business_date
       FROM reconciliation_items i JOIN reconciliations r ON r.id=i.reconciliation_id
       WHERE i.state='OPEN' ORDER BY r.business_date DESC LIMIT 20`,
      [],
    );
    const reconTodo = reconItems.rows.map((row) => {
      const ageHours = (now.getTime() - new Date(row.created_at).getTime()) / 3_600_000;
      return {
        key: `recon-item:${row.id}`,
        type: "RECON_DIFF",
        title: `对账差异：${row.provider} ${row.business_date}`,
        detail: `${row.discrepancy_code}${row.expected_fen !== null ? `；本地 ${(Number(row.expected_fen) / 100).toFixed(2)}` : ""}${row.actual_fen !== null ? `；渠道 ${(Number(row.actual_fen) / 100).toFixed(2)}` : ""}`,
        risk: (ageHours > 24 ? "HIGH" : "MEDIUM") as Risk,
        dueAt: null,
        href: "/admin/finance?tab=reconciliation",
      };
    });
    sections.push({ key: "reconciliations", label: "对账差异", count: reconItems.rowCount ?? reconTodo.length, items: sortItems(reconTodo) });
  }

  if (hasRole(roles, "SUPPORT") || hasRole(roles, "FINANCE")) {
    const holds = await query<{ id: string; order_no: string; review_due_at: Date; legal_hold_scope: string | null }>(
      `SELECT d.id, o.order_no, d.legal_hold_review_due_at AS review_due_at, d.legal_hold_scope
       FROM disputes d JOIN orders o ON o.id=d.order_id
       WHERE d.legal_hold_ref IS NOT NULL AND d.legal_hold_reviewed_by IS NULL AND d.legal_hold_review_due_at IS NOT NULL
       ORDER BY d.legal_hold_review_due_at ASC LIMIT 20`,
      [],
    );
    const holdItems = holds.rows.map((row) => ({
      key: `legal-hold:${row.id}`,
      type: "LEGAL_HOLD",
      title: `法律保全待复核：${row.order_no}`,
      detail: `复核截止 ${new Date(row.review_due_at).toISOString().slice(0, 16).replace("T", " ")} UTC`,
      risk: (new Date(row.review_due_at).toISOString() <= in1Day ? "HIGH" : "MEDIUM") as Risk,
      dueAt: new Date(row.review_due_at).toISOString(),
      href: "/admin/support?tab=disputes",
    }));
    sections.push({ key: "legal_holds", label: "法律保全复核", count: holds.rowCount ?? holdItems.length, items: sortItems(holdItems) });
  }

  if (hasRole(roles, "SUPPORT") || hasRole(roles, "FINANCE") || hasRole(roles, "REVIEWER")) {
    const caseRows = await query<{ id: string; type: string; priority: number; due_at: Date | null; resource_type: string | null; resource_id: string | null; created_at: Date }>(
      `SELECT id, type, priority, due_at, resource_type, resource_id, created_at FROM operational_cases
       WHERE state IN ('OPEN','ASSIGNED')
       ORDER BY priority ASC, due_at ASC NULLS LAST LIMIT 40`,
      [],
    );
    const caseItems = caseRows.rows
      .filter((row) => caseVisibleForRoles(row.type, roles))
      .slice(0, 20)
      .map((row) => ({
        key: `case:${row.id}`,
        type: "CASE",
        title: `待办案件：${row.type}`,
        detail: `${row.resource_type ?? ""} ${row.resource_id?.slice(0, 8) ?? ""}（优先级 ${row.priority}）`,
        risk: (row.priority <= 10 || (row.due_at && new Date(row.due_at).toISOString() <= nowIso) ? "HIGH" : row.priority <= 30 ? "MEDIUM" : "LOW") as Risk,
        dueAt: row.due_at ? new Date(row.due_at).toISOString() : null,
        href: "/admin/cases",
      }));
    sections.push({ key: "cases", label: "运营案件", count: caseItems.length, items: sortItems(caseItems) });
  }

  if (hasRole(roles, "SUPER_ADMIN")) {
    const approvals = await query<{ id: string; action_type: string; reason: string; expires_at: Date; created_at: Date }>(
      `SELECT id, action_type, reason, expires_at, created_at FROM approval_requests
       WHERE state='PENDING' ORDER BY created_at ASC LIMIT 20`,
      [],
    );
    const approvalItems = approvals.rows.map((row) => ({
      key: `approval:${row.id}`,
      type: "APPROVAL",
      title: `待复核：${row.action_type === "STAFF_ROLE_CHANGE" ? "角色变更" : "配置发布"}`,
      detail: row.reason,
      risk: "MEDIUM" as Risk,
      dueAt: new Date(row.expires_at).toISOString(),
      href: "/admin/config",
    }));
    sections.push({ key: "approvals", label: "双人复核", count: approvals.rowCount ?? approvalItems.length, items: sortItems(approvalItems) });
  }

  return { generatedAt: nowIso, sections };
}

export function caseVisibleForRoles(type: string, roles: StaffRole[]): boolean {
  const financeTypes = new Set(["REFUND_RETRY", "SETTLEMENT_BLOCKED", "COMPENSATION_PAYOUT", "RECON_DIFF"]);
  const reviewerTypes = new Set(["CLEANING_REVIEW"]);
  if (financeTypes.has(type)) return hasRole(roles, "FINANCE");
  if (reviewerTypes.has(type)) return hasRole(roles, "REVIEWER") || hasRole(roles, "FINANCE");
  return hasRole(roles, "SUPPORT");
}

/* ------------------------------ 订单查询 ------------------------------ */

/** DATE 列统一序列化为 YYYY-MM-DD（Asia/Shanghai），避免原始 ISO 时间串泄漏到界面。 */
function dateOnly(value: Date | string | null | undefined): string | null {
  if (value == null) return null;
  return value instanceof Date ? isoDate(value) : String(value).slice(0, 10);
}

export interface AdminOrderSummary {
  id: string;
  orderNo: string;
  state: string;
  version: number;
  dressTitle: string | null;
  useStart: string;
  useEnd: string;
  totalFen: number;
  createdAt: string;
  borrower: { nickname: string };
  owner: { nickname: string };
}

export async function listAdminOrders(input: {
  q?: string;
  phone?: string;
  state?: string;
  limit?: number;
  actorId: string;
}): Promise<AdminOrderSummary[]> {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
  const where: string[] = [];
  const params: unknown[] = [];
  const push = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };
  if (input.state) where.push(`o.state=${push(input.state)}`);
  if (input.q) {
    where.push(`o.order_no ILIKE ${push(`${input.q}%`)}`);
  }
  if (input.phone) {
    // 精确手机号查询按脱敏结果返回；访问本身写入审计（AC-103）。
    const { phoneLookupHmac } = await import("../crypto/keys.ts");
    const lookup = phoneLookupHmac(input.phone);
    const user = await query<{ id: string }>(`SELECT id FROM users WHERE phone_lookup_hmac=$1`, [lookup]);
    const userId = user.rows[0]?.id ?? null;
    where.push(`(o.borrower_id=${push(userId)} OR o.owner_id=$${params.length})`);
    await writeAudit({
      actorId: input.actorId,
      actorType: "STAFF",
      action: "ADMIN_ORDER_PHONE_LOOKUP",
      resourceType: "order",
      sensitiveAccess: true,
      reason: "phone_exact",
    });
  }
  const result = await query<any>(
    `SELECT o.id, o.order_no, o.state, o.version, o.use_start::text AS use_start, o.use_end::text AS use_end,
            o.quote_snapshot_json, o.dress_snapshot_json->>'title' AS dress_title, o.requested_at,
            b.nickname AS borrower_nickname, w.nickname AS owner_nickname
     FROM orders o JOIN users b ON b.id=o.borrower_id JOIN users w ON w.id=o.owner_id
     ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
     ORDER BY o.requested_at DESC LIMIT ${limit}`,
    params,
  );
  return result.rows.map((row: any) => ({
    id: row.id,
    orderNo: row.order_no,
    state: row.state,
    version: Number(row.version),
    dressTitle: row.dress_title ?? null,
    useStart: row.use_start,
    useEnd: row.use_end,
    totalFen: Number(row.quote_snapshot_json?.totalFen ?? 0),
    createdAt: new Date(row.requested_at).toISOString(),
    borrower: { nickname: row.borrower_nickname },
    owner: { nickname: row.owner_nickname },
  }));
}

/**
 * 运营订单详情：按角色过滤。手机号脱敏；FINANCE 默认看不到交付地址与联系方式；
 * SUPPORT 需要完整联系方式时走单独的 contact 接口并产生敏感审计。
 */
export async function getAdminOrderDetail(input: { orderId: string; roles: StaffRole[]; actorId: string }) {
  const orderResult = await query<any>(
    `SELECT o.*, b.nickname AS borrower_nickname, b.phone_ciphertext AS borrower_phone,
            w.nickname AS owner_nickname, w.phone_ciphertext AS owner_phone
     FROM orders o JOIN users b ON b.id=o.borrower_id JOIN users w ON w.id=o.owner_id
     WHERE o.id=$1`,
    [input.orderId],
  );
  const row = orderResult.rows[0];
  if (!row) throw new AppError("RESOURCE_NOT_FOUND");
  const finance = hasRole(input.roles, "FINANCE");
  const support = hasRole(input.roles, "SUPPORT");

  const [payments, refunds, settlements, cases, handover, dispute] = await Promise.all([
    query<any>(
      `SELECT id, state, amount_fen, provider_transaction_id AS provider_reference, paid_at FROM payments WHERE order_id=$1 ORDER BY created_at DESC`,
      [input.orderId],
    ),
    query<any>(
      `SELECT id, state, total_fen, reason_code, requested_at, retry_after, last_error_code FROM refunds WHERE order_id=$1 ORDER BY requested_at DESC`,
      [input.orderId],
    ),
    query<any>(
      `SELECT id, state, type, amount_fen, eligibility_snapshot, created_at FROM settlements WHERE order_id=$1 ORDER BY created_at DESC`,
      [input.orderId],
    ),
    query<any>(
      `SELECT id, type, state, priority, due_at, resolution, created_at FROM operational_cases
       WHERE (resource_type='order' AND resource_id=$1)
          OR (resource_type='fund_allocation' AND resource_id IN (
               SELECT fa.id FROM fund_allocations fa JOIN fund_components fc ON fc.id=fa.component_id
               JOIN payments p ON p.id=fc.payment_id WHERE p.order_id=$1))
       ORDER BY created_at DESC`,
      [input.orderId],
    ),
    query<any>(
      `SELECT id, direction, mode, event_type, carrier_code, tracking_no, claimed_at, verified_at, verified_by, counterpart_confirmed_at, asset_ids
       FROM handover_events WHERE order_id=$1 ORDER BY created_at DESC`,
      [input.orderId],
    ),
    query<any>(
      `SELECT id, state, type, requested_fen, reserved_deposit_fen, resolution, resolution_due_at FROM disputes WHERE order_id=$1 ORDER BY opened_at DESC LIMIT 1`,
      [input.orderId],
    ),
  ]);

  const components = await query<any>(
    `SELECT fc.component_type, fc.received_fen,
            COALESCE(SUM(fa.amount_fen) FILTER (WHERE fa.state IN ('RESERVED','IN_FLIGHT','SUCCEEDED')), 0) AS allocated_fen
     FROM fund_components fc JOIN payments p ON p.id=fc.payment_id
     LEFT JOIN fund_allocations fa ON fa.component_id=fc.id
     WHERE p.order_id=$1 GROUP BY fc.component_type, fc.received_fen`,
    [input.orderId],
  );

  const decrypt = (cipher: string | null) => (cipher ? decryptPhone(cipher) : null);
  const participants: Record<string, unknown> = {
    borrower: { id: row.borrower_id, nickname: row.borrower_nickname, phoneMasked: decrypt(row.borrower_phone) ? maskPhone(decrypt(row.borrower_phone)!) : null },
    owner: { id: row.owner_id, nickname: row.owner_nickname, phoneMasked: decrypt(row.owner_phone) ? maskPhone(decrypt(row.owner_phone)!) : null },
  };

  return {
    order: {
      id: row.id,
      orderNo: row.order_no,
      state: row.state,
      version: Number(row.version),
      createdAt: new Date(row.requested_at).toISOString(),
      useStart: dateOnly(row.use_start),
      useEnd: dateOnly(row.use_end),
      schedule: {
        dispatchBy: dateOnly(row.dispatch_by),
        receiveBy: dateOnly(row.receive_by),
        returnShipBy: dateOnly(row.return_ship_by),
        expectedReturnAt: dateOnly(row.expected_return_at),
      },
      quote: row.quote_snapshot_json,
      policySnapshot: row.policy_snapshot_json,
      dressSnapshot: row.dress_snapshot_json,
      // 交付地址/联系方式：FINANCE 默认不可见；SUPPORT 也在未显式核验前不展示明文。
      deliveryRestricted: true,
    },
    participants,
    finance: {
      payments: payments.rows.map((p) => ({
        id: p.id,
        state: p.state,
        amountFen: Number(p.amount_fen),
        providerReference: p.provider_reference,
        paidAt: p.paid_at,
      })),
      refunds: refunds.rows.map((r) => ({
        id: r.id,
        state: r.state,
        totalFen: Number(r.total_fen),
        reasonCode: r.reason_code,
        requestedAt: r.requested_at,
        retryAfter: r.retry_after,
        lastErrorCode: r.last_error_code,
      })),
      settlements: settlements.rows.map((s) => ({
        id: s.id,
        state: s.state,
        type: s.type,
        amountFen: Number(s.amount_fen),
        eligibility: s.eligibility_snapshot,
      })),
      components: components.rows.map((c) => ({
        componentType: c.component_type,
        receivedFen: Number(c.received_fen),
        allocatedFen: Number(c.allocated_fen),
      })),
      visibleToFinance: finance,
    },
    cases: cases.rows,
    handover: handover.rows,
    dispute: dispute.rows[0] ?? null,
    staffActions: {
      canVerifyHandover: support,
      canRevealContact: support,
      canRetryRefund: finance,
      canRetrySettlement: finance,
    },
  };
}

/** SUPPORT 核验联系方式（敏感读取，写审计）。 */
export async function revealOrderContact(input: { orderId: string; actorId: string; reason: string }) {
  const result = await query<{ delivery_snapshot_ciphertext: string | null }>(
    `SELECT delivery_snapshot_ciphertext FROM orders WHERE id=$1`,
    [input.orderId],
  );
  const row = result.rows[0];
  if (!row) throw new AppError("RESOURCE_NOT_FOUND");
  await writeAudit({
    actorId: input.actorId,
    actorType: "STAFF",
    action: "ADMIN_CONTACT_REVEALED",
    resourceType: "order",
    resourceId: input.orderId,
    reason: input.reason,
    sensitiveAccess: true,
  });
  if (!row.delivery_snapshot_ciphertext) return { delivery: null };
  const { decryptAddress } = await import("../crypto/pii.ts");
  try {
    return { delivery: JSON.parse(decryptAddress(row.delivery_snapshot_ciphertext)) };
  } catch {
    return { delivery: null };
  }
}

/* ------------------------------ 案件（operational_cases） ------------------------------ */

export interface AdminCaseView {
  id: string;
  type: string;
  state: string;
  priority: number;
  resourceType: string | null;
  resourceId: string | null;
  resourceLabel: string | null;
  dueAt: string | null;
  resolution: string | null;
  assignedTo: { id: string; nickname: string } | null;
  createdAt: string;
  version: number;
}

async function enrichCaseLabels(rows: any[]): Promise<Map<string, string>> {
  const labels = new Map<string, string>();
  const byType = new Map<string, string[]>();
  for (const row of rows) {
    if (!row.resource_type || !row.resource_id) continue;
    const list = byType.get(row.resource_type) ?? [];
    list.push(row.resource_id);
    byType.set(row.resource_type, list);
  }
  const loaders: Record<string, { sql: string; format: (row: any) => string }> = {
    order: { sql: `SELECT id, order_no FROM orders WHERE id = ANY($1::uuid[])`, format: (r) => r.order_no },
    refund: {
      sql: `SELECT r.id, o.order_no, r.total_fen FROM refunds r JOIN orders o ON o.id=r.order_id WHERE r.id = ANY($1::uuid[])`,
      format: (r) => `退款 ¥${(Number(r.total_fen) / 100).toFixed(2)}（${r.order_no}）`,
    },
    settlement: {
      sql: `SELECT s.id, o.order_no, s.amount_fen, s.type FROM settlements s JOIN orders o ON o.id=s.order_id WHERE s.id = ANY($1::uuid[])`,
      format: (r) => `${r.type === "CLEANING" ? "清洗结算" : "赔付"} ¥${(Number(r.amount_fen) / 100).toFixed(2)}（${r.order_no}）`,
    },
    fund_allocation: {
      sql: `SELECT fa.id, fa.amount_fen, fa.kind, o.order_no FROM fund_allocations fa
            JOIN fund_components fc ON fc.id=fa.component_id JOIN payments p ON p.id=fc.payment_id
            JOIN orders o ON o.id=p.order_id WHERE fa.id = ANY($1::uuid[])`,
      format: (r) => `${r.kind === "COMPENSATION" ? "赔付" : "资金"} ¥${(Number(r.amount_fen) / 100).toFixed(2)}（${r.order_no}）`,
    },
    dispute: {
      sql: `SELECT d.id, d.type, o.order_no FROM disputes d JOIN orders o ON o.id=d.order_id WHERE d.id = ANY($1::uuid[])`,
      format: (r) => `争议 ${r.type}（${r.order_no}）`,
    },
    cleaning_record: {
      sql: `SELECT c.id, o.order_no FROM cleaning_records c JOIN orders o ON o.id=c.order_id WHERE c.id = ANY($1::uuid[])`,
      format: (r) => `清洗凭证（${r.order_no}）`,
    },
  };
  for (const [type, ids] of byType) {
    const loader = loaders[type];
    if (!loader) continue;
    const result = await query<any>(loader.sql, [ids]);
    for (const item of result.rows) labels.set(`${type}:${item.id}`, loader.format(item));
  }
  return labels;
}

export async function listAdminCases(input: {
  roles: StaffRole[];
  state?: string;
  type?: string;
  assignedToMe?: string;
  limit?: number;
}): Promise<AdminCaseView[]> {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
  const where: string[] = [];
  const params: unknown[] = [];
  if (input.state) {
    params.push(input.state);
    where.push(`c.state=$${params.length}`);
  }
  if (input.type) {
    params.push(input.type);
    where.push(`c.type=$${params.length}`);
  }
  if (input.assignedToMe) {
    params.push(input.assignedToMe);
    where.push(`c.assigned_to=$${params.length}`);
  }
  const result = await query<any>(
    `SELECT c.*, u.nickname AS assignee_nickname FROM operational_cases c
     LEFT JOIN users u ON u.id=c.assigned_to
     ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
     ORDER BY CASE WHEN c.state='OPEN' THEN 0 ELSE 1 END, c.priority ASC, c.created_at DESC LIMIT ${limit}`,
    params,
  );
  const rows = result.rows.filter((row) => caseVisibleForRoles(row.type, input.roles));
  const labels = await enrichCaseLabels(rows);
  return rows.map((row) => ({
    id: row.id,
    type: row.type,
    state: row.state,
    priority: row.priority,
    resourceType: row.resource_type,
    resourceId: row.resource_id,
    resourceLabel: row.resource_type && row.resource_id ? labels.get(`${row.resource_type}:${row.resource_id}`) ?? null : null,
    dueAt: row.due_at ? new Date(row.due_at).toISOString() : null,
    resolution: row.resolution,
    assignedTo: row.assigned_to ? { id: row.assigned_to, nickname: row.assignee_nickname ?? "" } : null,
    createdAt: new Date(row.created_at).toISOString(),
    version: Number(row.version),
  }));
}

export async function assignCase(input: { caseId: string; actorId: string; assigneeId: string; expectedVersion: number }) {
  return withTransaction(async (client) => {
    const row = await client.query<any>(`SELECT * FROM operational_cases WHERE id=$1 FOR UPDATE`, [input.caseId]);
    const item = row.rows[0];
    if (!item) throw new AppError("RESOURCE_NOT_FOUND");
    if (Number(item.version) !== input.expectedVersion) throw new AppError("VERSION_CONFLICT");
    if (!["OPEN", "ASSIGNED"].includes(item.state)) {
      throw new AppError("ORDER_STATE_CONFLICT", { message: "该案件已结束，不能指派。" });
    }
    const assigneeRoles = await userRoles(input.assigneeId);
    if (!assigneeRoles.length) throw new AppError("VALIDATION_FAILED", { message: "被指派人不是运营人员。" });
    await client.query(
      `UPDATE operational_cases SET state='ASSIGNED', assigned_to=$2, updated_at=now(), version=version+1 WHERE id=$1`,
      [input.caseId, input.assigneeId],
    );
    await writeAudit(
      {
        actorId: input.actorId,
        actorType: "STAFF",
        action: "CASE_ASSIGNED",
        resourceType: "operational_case",
        resourceId: input.caseId,
        reason: `assigned_to:${input.assigneeId}`,
      },
      client,
    );
    return { state: "ASSIGNED" as const };
  });
}

export async function resolveCase(input: {
  caseId: string;
  actorId: string;
  roles: StaffRole[];
  resolutionCode: string;
  reason: string;
  evidenceIds?: string[];
  now?: Date;
}) {
  const now = input.now ?? new Date();
  return withTransaction(async (client) => {
    const row = await client.query<any>(`SELECT * FROM operational_cases WHERE id=$1 FOR UPDATE`, [input.caseId]);
    const item = row.rows[0];
    if (!item) throw new AppError("RESOURCE_NOT_FOUND");
    if (!["OPEN", "ASSIGNED"].includes(item.state)) {
      throw new AppError("ORDER_STATE_CONFLICT", { message: "该案件已结束。" });
    }
    // 对应角色的 staff 才能结案；资金类案件必须 FINANCE。
    const financeTypes = new Set(["REFUND_RETRY", "SETTLEMENT_BLOCKED", "COMPENSATION_PAYOUT", "RECON_DIFF"]);
    if (financeTypes.has(item.type) && !hasRole(input.roles, "FINANCE")) {
      throw new AppError("FORBIDDEN", { message: "资金类案件需要财务处理。" });
    }
    if (!financeTypes.has(item.type) && item.type === "CLEANING_REVIEW" && !hasRole(input.roles, "REVIEWER") && !hasRole(input.roles, "FINANCE")) {
      throw new AppError("FORBIDDEN", { message: "清洗凭证案件需要审核或财务处理。" });
    }
    if (!financeTypes.has(item.type) && item.type !== "CLEANING_REVIEW" && !hasRole(input.roles, "SUPPORT")) {
      throw new AppError("FORBIDDEN", { message: "该案件需要客服处理。" });
    }
    const resolution = `${input.resolutionCode}：${input.reason}`;
    await client.query(
      `UPDATE operational_cases SET state='RESOLVED', resolution=$2, resolved_at=$3, updated_at=$3, version=version+1 WHERE id=$1`,
      [input.caseId, resolution, now.toISOString()],
    );
    await writeAudit(
      {
        actorId: input.actorId,
        actorType: "STAFF",
        action: "CASE_RESOLVED",
        resourceType: "operational_case",
        resourceId: input.caseId,
        reason: resolution,
      },
      client,
    );
    return { state: "RESOLVED" as const, resolution };
  });
}

/* ------------------------------ 用户视图与限制操作辅助 ------------------------------ */

export async function searchUsers(input: { q?: string; phone?: string; actorId: string }) {
  const results: Array<{
    id: string;
    nickname: string;
    status: string;
    roles: StaffRole[];
    phoneMasked: string | null;
    restriction: { id: string; reason: string; expiresAt: string | null } | null;
  }> = [];
  const rows = input.phone
    ? (
        await (async () => {
          const { phoneLookupHmac } = await import("../crypto/keys.ts");
          return query<any>(`SELECT * FROM users WHERE phone_lookup_hmac=$1`, [phoneLookupHmac(input.phone!)]);
        })()
      ).rows
    : (
        await query<any>(`SELECT * FROM users WHERE nickname ILIKE $1 ORDER BY created_at DESC LIMIT 20`, [
          `%${input.q ?? ""}%`,
        ])
      ).rows;
  if (input.phone) {
    await writeAudit({
      actorId: input.actorId,
      actorType: "STAFF",
      action: "ADMIN_USER_PHONE_LOOKUP",
      resourceType: "user",
      sensitiveAccess: true,
      reason: "phone_exact",
    });
  }
  for (const row of rows) {
    const restrictions = await query<{ id: string; reason: string; expires_at: Date | null }>(
      `SELECT id, reason, expires_at FROM user_restrictions WHERE user_id=$1 AND lifted_at IS NULL ORDER BY created_at DESC LIMIT 1`,
      [row.id],
    );
    results.push({
      id: row.id,
      nickname: row.nickname,
      status: row.status,
      roles: await userRoles(row.id),
      phoneMasked: maskPhone(decryptPhone(row.phone_ciphertext)),
      restriction: restrictions.rows[0]
        ? {
            id: restrictions.rows[0].id,
            reason: restrictions.rows[0].reason,
            expiresAt: restrictions.rows[0].expires_at ? new Date(restrictions.rows[0].expires_at).toISOString() : null,
          }
        : null,
    });
  }
  return results;
}

/* ------------------------------ 审计查询 ------------------------------ */

export async function queryAuditLogs(input: {
  resourceType?: string;
  resourceId?: string;
  actorId?: string;
  action?: string;
  sensitiveOnly?: boolean;
  since?: string;
  until?: string;
  limit?: number;
}) {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
  const where: string[] = [];
  const params: unknown[] = [];
  const push = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };
  if (input.resourceType) where.push(`resource_type=${push(input.resourceType)}`);
  if (input.resourceId) where.push(`resource_id=${push(input.resourceId)}`);
  if (input.actorId) where.push(`actor_id=${push(input.actorId)}`);
  if (input.action) where.push(`action=${push(input.action)}`);
  if (input.sensitiveOnly) where.push(`sensitive_access=true`);
  if (input.since) where.push(`created_at >= ${push(input.since)}`);
  if (input.until) where.push(`created_at < ${push(input.until)}`);
  const result = await query<any>(
    `SELECT id, actor_id, actor_type, action, resource_type, resource_id, reason, sensitive_access, request_id, created_at
     FROM audit_logs
     ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
     ORDER BY created_at DESC LIMIT ${limit}`,
    params,
  );
  return result.rows.map((row) => ({
    id: row.id,
    actorId: row.actor_id,
    actorType: row.actor_type,
    action: row.action,
    resourceType: row.resource_type,
    resourceId: row.resource_id,
    reason: row.reason,
    sensitiveAccess: row.sensitive_access,
    requestId: row.request_id,
    createdAt: new Date(row.created_at).toISOString(),
  }));
}

/* ------------------------------ 精选配置 ------------------------------ */

export async function listFeaturedAdmin() {
  const featured = await query<any>(
    `SELECT f.dress_id, f.sort_order, f.enabled, r.city_code, r.title
     FROM featured_dresses f JOIN dresses d ON d.id=f.dress_id
     LEFT JOIN dress_revisions r ON r.id=d.approved_revision_id
     WHERE d.archived_at IS NULL
     ORDER BY f.sort_order ASC`,
    [],
  );
  const candidates = await query<any>(
    `SELECT d.id AS dress_id, r.title, r.city_code, r.reviewed_at
     FROM dresses d JOIN dress_revisions r ON r.id=d.approved_revision_id
     WHERE d.archived_at IS NULL AND r.review_state='APPROVED'
     ORDER BY r.reviewed_at DESC NULLS LAST LIMIT 30`,
    [],
  );
  return {
    featured: featured.rows.map((row) => ({
      dressId: row.dress_id,
      title: row.title ?? "未命名",
      cityCode: row.city_code,
      sortOrder: row.sort_order,
      enabled: row.enabled,
    })),
    candidates: candidates.rows.map((row) => ({
      dressId: row.dress_id,
      title: row.title ?? "未命名",
      cityCode: row.city_code,
      inFeatured: featured.rows.some((f: any) => f.dress_id === row.dress_id && f.enabled),
    })),
  };
}

/** 精选顺序：只能选择已审核通过、未归档的礼服（不能指定草稿）。 */
export async function updateFeatured(input: { actorId: string; dressIds: string[] }) {
  const unique = [...new Set(input.dressIds)].slice(0, 20);
  return withTransaction(async (client) => {
    for (const dressId of unique) {
      const check = await client.query(
        `SELECT 1 FROM dresses d JOIN dress_revisions r ON r.id=d.approved_revision_id
         WHERE d.id=$1 AND d.archived_at IS NULL AND r.review_state='APPROVED'`,
        [dressId],
      );
      if (!check.rowCount) throw new AppError("VALIDATION_FAILED", { message: "只能选择已审核通过的礼服。" });
    }
    await client.query(`UPDATE featured_dresses SET enabled=false WHERE dress_id <> ALL($1::uuid[])`, [unique]);
    for (let index = 0; index < unique.length; index += 1) {
      await client.query(
        `INSERT INTO featured_dresses (dress_id, sort_order, enabled, starts_at, ends_at)
         VALUES ($1,$2,true,NULL,NULL)
         ON CONFLICT (dress_id) DO UPDATE SET sort_order=$2, enabled=true, starts_at=NULL, ends_at=NULL`,
        [unique[index], index],
      );
    }
    await writeAudit(
      {
        actorId: input.actorId,
        actorType: "STAFF",
        action: "FEATURED_UPDATED",
        resourceType: "featured",
        reason: `${unique.length} items`,
      },
      client,
    );
    return { count: unique.length };
  });
}

export type { PoolClient };

/* ------------------------------ 举报处理 ------------------------------ */

export async function listAdminReports(input: { state?: string; limit?: number } = {}) {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
  const params: unknown[] = [];
  let where = "";
  if (input.state) {
    params.push(input.state);
    where = `WHERE c.state=$1`;
  }
  const result = await query<any>(
    `SELECT c.*, u.nickname AS reporter_nickname, o.order_no, r.title AS dress_title
     FROM content_reports c
     JOIN users u ON u.id=c.reporter_id
     LEFT JOIN orders o ON o.id=c.order_id
     LEFT JOIN dress_revisions r ON r.id=(SELECT approved_revision_id FROM dresses WHERE id=c.dress_id)
     ${where} ORDER BY c.created_at DESC LIMIT ${limit}`,
    params,
  );
  return result.rows.map((row) => ({
    id: row.id,
    reasonCode: row.reason_code,
    text: row.text,
    state: row.state,
    reporter: { nickname: row.reporter_nickname },
    orderNo: row.order_no,
    dressTitle: row.dress_title,
    createdAt: new Date(row.created_at).toISOString(),
  }));
}

export async function resolveReport(input: { reportId: string; actorId: string; decision: "RESOLVED" | "DISMISSED"; reason: string }) {
  return withTransaction(async (client) => {
    const row = await client.query<{ state: string }>(`SELECT state FROM content_reports WHERE id=$1 FOR UPDATE`, [
      input.reportId,
    ]);
    if (!row.rowCount) throw new AppError("RESOURCE_NOT_FOUND");
    if (!["OPEN", "ASSIGNED"].includes(row.rows[0]!.state)) {
      throw new AppError("ORDER_STATE_CONFLICT", { message: "该举报已处理。" });
    }
    await client.query(`UPDATE content_reports SET state=$2, updated_at=now() WHERE id=$1`, [input.reportId, input.decision]);
    await writeAudit(
      {
        actorId: input.actorId,
        actorType: "STAFF",
        action: "REPORT_RESOLVED",
        resourceType: "content_report",
        resourceId: input.reportId,
        reason: `${input.decision}:${input.reason}`,
      },
      client,
    );
    return { state: input.decision };
  });
}
