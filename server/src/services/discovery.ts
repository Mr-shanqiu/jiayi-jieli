import { query } from "../db/client.ts";
import { AppError } from "../http/errors.ts";
import { DEFAULT_POLICY } from "../../../shared/protocol.ts";
import { cityNameOf } from "../../../shared/cities.ts";
import { computePlan, validatePlanWindow } from "../domain/plan.ts";
import { isoDate } from "../util/time.ts";
import { currentConsentVersions } from "./account.ts";
import { getOperationsStatus } from "./operations.ts";
import { getConfig } from "../config.ts";

/**
 * 公开发现：首页精选、目录、详情、档期。
 *
 * 规则：
 * - 只有“已审核 + 未归档”的礼服可公开；从未公开的草稿/待审一律 404（AC-028）。
 * - 公开数据不含手机号、地址、原图对象 key。
 * - 日期一律按完整占用区间 [dispatchBy, occupiedEndExclusive) 判断（PG-02）。
 * - 不做虚构统计：接力次数来自已完成订单，无数据就是 0。
 */

const ACTIVE_RESERVATION_STATES = "('HOLD','CONFIRMED','ACTIVE','RELEASE_PENDING')";

const SUMMARY_COLUMNS = `
  d.id,
  d.accepting_requests,
  d.physical_state,
  d.archived_at,
  d.created_at,
  d.owner_id,
  ar.id AS revision_id,
  ar.title,
  ar.category,
  ar.city_code,
  ar.size_labels,
  ar.photo_asset_ids,
  ar.cleaning_cap_fen,
  ar.deposit_fen,
  ar.agreed_value_fen,
  u.nickname AS owner_nickname,
  u.created_at AS owner_joined_at,
  (SELECT count(*) FROM orders o WHERE o.owner_id = d.owner_id AND o.state = 'COMPLETED') AS owner_completed_count,
  (SELECT min(r.start_date)::text FROM reservations r
    WHERE r.dress_id = d.id AND r.state IN ${ACTIVE_RESERVATION_STATES}
      AND r.end_date_exclusive > current_date) AS next_reserved_date
`;

interface SummaryRow {
  id: string;
  accepting_requests: boolean;
  physical_state: string;
  archived_at: Date | null;
  created_at: Date;
  owner_id: string;
  revision_id: string | null;
  title: string | null;
  category: string | null;
  city_code: string | null;
  size_labels: string[];
  photo_asset_ids: string[];
  cleaning_cap_fen: string | null;
  deposit_fen: string | null;
  agreed_value_fen: string | null;
  owner_nickname: string;
  owner_joined_at: Date;
  owner_completed_count: string;
  next_reserved_date: string | null;
  is_favorite?: boolean;
}

function coverUrl(assetIds: string[] | null): string | null {
  const id = assetIds?.[0];
  return id ? `/api/v1/uploads/${id}/file` : null;
}

export interface DressSummary {
  id: string;
  title: string;
  category: string;
  cityCode: string | null;
  cityName: string | null;
  sizeLabels: string[];
  coverUrl: string | null;
  cleaningCapFen: number;
  depositFen: number;
  currency: "CNY";
  acceptingRequests: boolean;
  availabilityLabel: string;
  archived: boolean;
  owner: { nickname: string; completedCount: number; joinedAt: string };
  isFavorite?: boolean;
}

function availabilityLabel(row: SummaryRow): string {
  if (row.archived_at) return "已下架";
  if (!row.accepting_requests) return "暂停申请";
  if (row.next_reserved_date) {
    const month = Number(row.next_reserved_date.slice(5, 7));
    const day = Number(row.next_reserved_date.slice(8, 10));
    return `${month} 月 ${day} 日起可申请`;
  }
  return "可申请";
}

function toSummary(row: SummaryRow): DressSummary {
  return {
    id: row.id,
    title: row.title ?? "未命名嫁衣",
    category: row.category ?? "",
    cityCode: row.city_code,
    cityName: cityNameOf(row.city_code),
    sizeLabels: row.size_labels ?? [],
    coverUrl: coverUrl(row.photo_asset_ids),
    cleaningCapFen: row.cleaning_cap_fen === null ? 0 : Number(row.cleaning_cap_fen),
    depositFen: row.deposit_fen === null ? 0 : Number(row.deposit_fen),
    currency: "CNY",
    acceptingRequests: row.accepting_requests,
    availabilityLabel: availabilityLabel(row),
    archived: !!row.archived_at,
    owner: {
      nickname: row.owner_nickname,
      completedCount: Number(row.owner_completed_count),
      joinedAt: new Date(row.owner_joined_at).toISOString(),
    },
    ...(row.is_favorite === undefined || row.is_favorite === null ? {} : { isFavorite: row.is_favorite }),
  };
}

export interface DressFilters {
  q?: string;
  category?: string;
  cityCode?: string;
  size?: string;
  useStart?: string;
  useEnd?: string;
  maxCleaningFen?: number;
  depositFen?: number;
  deliveryMethod?: string;
  sort: "newest" | "cleaning_asc";
  cursor?: string;
  limit: number;
}

interface CursorPayload {
  v: string;
  id: string;
}

function encodeCursor(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeCursor(sort: string, value: string): CursorPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    throw new AppError("VALIDATION_FAILED", { fieldErrors: { cursor: "分页标识无效。" } });
  }
  const payload = parsed as CursorPayload;
  if (!payload || typeof payload.v !== "string" || typeof payload.id !== "string") {
    throw new AppError("VALIDATION_FAILED", { fieldErrors: { cursor: "分页标识无效。" } });
  }
  void sort;
  return payload;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/** 目录查询。日期筛选按完整占用区间；无结果返回空数组，不混入不符合的礼服。 */
export async function listDresses(
  filters: DressFilters,
  viewerId: string | null,
  today: string,
): Promise<{ items: DressSummary[]; nextCursor: string | null; appliedFilters: DressFilters }> {
  const params: unknown[] = [];
  const where: string[] = [
    `d.approved_revision_id IS NOT NULL`,
    `d.archived_at IS NULL`,
    `ar.review_state = 'APPROVED'`,
  ];

  if (filters.q) {
    params.push(`%${escapeLike(filters.q)}%`);
    where.push(`(ar.title ILIKE $${params.length} ESCAPE '\\' OR ar.story ILIKE $${params.length} ESCAPE '\\')`);
  }
  if (filters.category) {
    params.push(filters.category);
    where.push(`ar.category = $${params.length}`);
  }
  if (filters.cityCode) {
    params.push(filters.cityCode);
    where.push(`ar.city_code = $${params.length}`);
  }
  if (filters.size) {
    params.push(filters.size);
    where.push(`$${params.length} = ANY(ar.size_labels)`);
  }
  if (filters.maxCleaningFen !== undefined) {
    params.push(filters.maxCleaningFen);
    where.push(`ar.cleaning_cap_fen IS NOT NULL AND ar.cleaning_cap_fen <= $${params.length}`);
  }
  if (filters.depositFen !== undefined) {
    params.push(filters.depositFen);
    where.push(`ar.deposit_fen = $${params.length}`);
  }
  if (filters.deliveryMethod) {
    params.push(filters.deliveryMethod);
    where.push(`$${params.length} = ANY(ar.delivery_methods)`);
  }

  if (filters.useStart || filters.useEnd) {
    const useStart = filters.useStart ?? filters.useEnd!;
    const useEnd = filters.useEnd ?? filters.useStart!;
    const window = validatePlanWindow({ useStart, useEnd, today });
    // 浏览时的日期筛选只校验区间本身（顺序、最长使用期）；提前量由申请页提示。
    if (window.errors.useEnd) {
      throw new AppError("VALIDATION_FAILED", { fieldErrors: { useEnd: window.errors.useEnd } });
    }
    const plan = computePlan({ useStart, useEnd });
    params.push(plan.occupiedStart, plan.occupiedEndExclusive);
    const startParam = params.length - 1;
    const endParam = params.length;
    where.push(
      `NOT EXISTS (
        SELECT 1 FROM reservations r
        WHERE r.dress_id = d.id AND r.state IN ${ACTIVE_RESERVATION_STATES}
          AND daterange(r.start_date, r.end_date_exclusive, '[)') && daterange($${startParam}::date, $${endParam}::date, '[)')
      )`,
    );
    where.push(
      `NOT EXISTS (
        SELECT 1 FROM dress_blocks b
        WHERE b.dress_id = d.id
          AND daterange(b.start_date, b.end_date_exclusive, '[)') && daterange($${startParam}::date, $${endParam}::date, '[)')
      )`,
    );
    where.push(`d.accepting_requests = true`, `d.physical_state = 'READY'`);
  }

  let orderBy: string;
  if (filters.sort === "cleaning_asc") {
    orderBy = `ar.cleaning_cap_fen ASC NULLS LAST, d.id ASC`;
  } else {
    orderBy = `d.created_at DESC, d.id DESC`;
  }

  if (filters.cursor) {
    const cursor = decodeCursor(filters.sort, filters.cursor);
    if (filters.sort === "cleaning_asc") {
      params.push(Number(cursor.v), cursor.id);
      where.push(
        `(COALESCE(ar.cleaning_cap_fen, 9223372036854775807) > $${params.length - 1}::bigint
          OR (COALESCE(ar.cleaning_cap_fen, 9223372036854775807) = $${params.length - 1}::bigint AND d.id > $${params.length}::uuid))`,
      );
    } else {
      params.push(cursor.v, cursor.id);
      where.push(
        `(d.created_at < $${params.length - 1}::timestamptz
          OR (d.created_at = $${params.length - 1}::timestamptz AND d.id < $${params.length}::uuid))`,
      );
    }
  }

  params.push(filters.limit + 1);
  const limitParam = params.length;
  const favoriteSelect = viewerId
    ? `EXISTS (SELECT 1 FROM favorites f WHERE f.user_id = $${limitParam + 1} AND f.dress_id = d.id) AS is_favorite`
    : `NULL::boolean AS is_favorite`;
  if (viewerId) params.push(viewerId);

  const rows = await query<SummaryRow>(
    `SELECT ${SUMMARY_COLUMNS}, ${favoriteSelect}
     FROM dresses d
     JOIN dress_revisions ar ON ar.id = d.approved_revision_id
     JOIN users u ON u.id = d.owner_id
     WHERE ${where.join(" AND ")}
     ORDER BY ${orderBy}
     LIMIT $${limitParam}`,
    params,
  );

  const hasMore = rows.rows.length > filters.limit;
  const page = hasMore ? rows.rows.slice(0, filters.limit) : rows.rows;
  const last = page[page.length - 1];
  const nextCursor =
    hasMore && last
      ? encodeCursor({
          v:
            filters.sort === "cleaning_asc"
              ? String(last.cleaning_cap_fen ?? "9223372036854775807")
              : new Date(last.created_at).toISOString(),
          id: last.id,
        })
      : null;

  return { items: page.map(toSummary), nextCursor, appliedFilters: filters };
}

export interface DressDetail extends DressSummary {
  revisionId: string;
  photos: Array<{ id: string; url: string; alt: string }>;
  story: string | null;
  measurements: Record<string, unknown>;
  condition: Record<string, unknown>;
  accessories: unknown[];
  cleaningInstructions: string | null;
  deliveryMethods: string[];
  agreedValueFen: number;
  policyVersion: string;
  canApply: boolean;
  requiresLogin: boolean;
  unavailableReason: "ARCHIVED" | "NOT_ACCEPTING" | "NOT_READY" | "SELF_OWNED" | null;
}

export async function getDressDetail(dressId: string, viewerId: string | null): Promise<DressDetail> {
  const rows = await query<
    SummaryRow & {
      story: string | null;
      measurements_json: Record<string, unknown>;
      condition_json: Record<string, unknown>;
      accessories_json: unknown[];
      cleaning_instructions: string | null;
      delivery_methods: string[];
      review_state: string;
    }
  >(
    `SELECT ${SUMMARY_COLUMNS},
            ar.story, ar.measurements_json, ar.condition_json, ar.accessories_json,
            ar.cleaning_instructions, ar.delivery_methods, ar.review_state
     FROM dresses d
     JOIN dress_revisions ar ON ar.id = d.approved_revision_id
     JOIN users u ON u.id = d.owner_id
     WHERE d.id = $1`,
    [dressId],
  );
  const row = rows.rows[0];
  if (!row || row.review_state !== "APPROVED") throw new AppError("RESOURCE_NOT_FOUND");

  const versions = await currentConsentVersions();
  let unavailableReason: DressDetail["unavailableReason"] = null;
  if (row.archived_at) unavailableReason = "ARCHIVED";
  else if (viewerId && viewerId === row.owner_id) unavailableReason = "SELF_OWNED";
  else if (!row.accepting_requests) unavailableReason = "NOT_ACCEPTING";
  else if (row.physical_state !== "READY") unavailableReason = "NOT_READY";

  return {
    ...toSummary(row),
    revisionId: row.revision_id!,
    photos: (row.photo_asset_ids ?? []).map((id, index) => ({
      id,
      url: `/api/v1/uploads/${id}/file`,
      alt: index === 0 ? `${row.title ?? "嫁衣"} 实拍照片` : `${row.title ?? "嫁衣"} 实拍照片 ${index + 1}`,
    })),
    story: row.story,
    measurements: row.measurements_json,
    condition: row.condition_json,
    accessories: row.accessories_json,
    cleaningInstructions: row.cleaning_instructions,
    deliveryMethods: row.delivery_methods,
    agreedValueFen: row.agreed_value_fen === null ? 0 : Number(row.agreed_value_fen),
    policyVersion: versions.BORROW_RULES ?? "v1-draft",
    canApply: unavailableReason === null,
    requiresLogin: !viewerId,
    unavailableReason,
  };
}

export interface AvailabilityResult {
  dressId: string;
  from: string;
  to: string;
  serverTime: string;
  ruleVersion: string;
  disabledRanges: Array<{ start: string; endExclusive: string; reason: "RESERVED" | "BLOCKED" }>;
  acceptingRequests: boolean;
  computedSchedule?: ReturnType<typeof computePlan>;
  available?: boolean;
}

export async function getAvailability(input: {
  dressId: string;
  from: string;
  to: string;
  useStart?: string;
  useEnd?: string;
  today: string;
  now: string;
}): Promise<AvailabilityResult> {
  const dress = await query<{ id: string; approved_revision_id: string | null; accepting_requests: boolean }>(
    `SELECT id, approved_revision_id, accepting_requests FROM dresses WHERE id=$1 AND archived_at IS NULL`,
    [input.dressId],
  );
  const row = dress.rows[0];
  if (!row || !row.approved_revision_id) throw new AppError("RESOURCE_NOT_FOUND");

  const spanDays = Math.round(
    (Date.parse(`${input.to}T00:00:00Z`) - Date.parse(`${input.from}T00:00:00Z`)) / 86_400_000,
  );
  if (Number.isNaN(spanDays) || spanDays < 0) {
    throw new AppError("VALIDATION_FAILED", { fieldErrors: { to: "结束日期需晚于开始日期。" } });
  }
  if (spanDays > 180) {
    throw new AppError("VALIDATION_FAILED", { fieldErrors: { to: "一次最多查询 180 天。" } });
  }

  const reserved = await query<{ start_date: string; end_date_exclusive: string }>(
    `SELECT start_date::text, end_date_exclusive::text FROM reservations
     WHERE dress_id=$1 AND state IN ${ACTIVE_RESERVATION_STATES}
       AND daterange(start_date, end_date_exclusive, '[)') && daterange($2::date, $3::date, '[)')
     ORDER BY start_date`,
    [input.dressId, input.from, input.to],
  );
  const blocked = await query<{ start_date: string; end_date_exclusive: string }>(
    `SELECT start_date::text, end_date_exclusive::text FROM dress_blocks
     WHERE dress_id=$1
       AND daterange(start_date, end_date_exclusive, '[)') && daterange($2::date, $3::date, '[)')
     ORDER BY start_date`,
    [input.dressId, input.from, input.to],
  );

  const disabledRanges: AvailabilityResult["disabledRanges"] = [
    ...reserved.rows.map((r) => ({ start: r.start_date, endExclusive: r.end_date_exclusive, reason: "RESERVED" as const })),
    ...blocked.rows.map((r) => ({ start: r.start_date, endExclusive: r.end_date_exclusive, reason: "BLOCKED" as const })),
  ].sort((a, b) => a.start.localeCompare(b.start));

  const versions = await currentConsentVersions();
  const result: AvailabilityResult = {
    dressId: input.dressId,
    from: input.from,
    to: input.to,
    serverTime: input.now,
    ruleVersion: versions.BORROW_RULES ?? "v1-draft",
    disabledRanges,
    acceptingRequests: row.accepting_requests,
  };

  if (input.useStart && input.useEnd) {
    const plan = computePlan({ useStart: input.useStart, useEnd: input.useEnd });
    const overlaps = disabledRanges.some(
      (range) => range.start < plan.occupiedEndExclusive && plan.occupiedStart < range.endExclusive,
    );
    result.computedSchedule = plan;
    result.available = !overlaps && row.accepting_requests;
  } else if (input.useStart || input.useEnd) {
    throw new AppError("VALIDATION_FAILED", { fieldErrors: { useStart: "请同时选择使用开始和结束日期。" } });
  }
  return result;
}

const HOW_IT_WORKS = [
  { step: 1, title: "找到心仪嫁衣", body: "查看实测尺寸、衣况和档期，选择适合自己的那一件。" },
  { step: 2, title: "提交借用申请", body: "告知婚期与尺寸，和衣主确认交接方式及费用，申请通过后再支付。" },
  { step: 3, title: "穿上它，去幸福", body: "收衣后核对衣况与配件，安心迎接属于你的日子。" },
  { step: 4, title: "归还，继续传递", body: "按约定寄回，检查并清洗后，等待下一场幸福。" },
];

export async function getHome(viewerId: string | null, now: Date) {
  const featured = await query<SummaryRow & { sort_order: number }>(
    `SELECT ${SUMMARY_COLUMNS}, f.sort_order
     FROM featured_dresses f
     JOIN dresses d ON d.id = f.dress_id
     JOIN dress_revisions ar ON ar.id = d.approved_revision_id
     JOIN users u ON u.id = d.owner_id
     WHERE f.enabled AND d.archived_at IS NULL AND ar.review_state='APPROVED'
       AND (f.starts_at IS NULL OR f.starts_at <= $1)
       AND (f.ends_at IS NULL OR f.ends_at > $1)
     ORDER BY f.sort_order ASC, d.created_at DESC
     LIMIT 4`,
    [now],
  );

  const rows: SummaryRow[] = [...featured.rows];
  if (rows.length < 3) {
    const seen = new Set(rows.map((row) => row.id));
    const fallback = await query<SummaryRow>(
      `SELECT ${SUMMARY_COLUMNS}
       FROM dresses d
       JOIN dress_revisions ar ON ar.id = d.approved_revision_id
       JOIN users u ON u.id = d.owner_id
       WHERE d.archived_at IS NULL AND ar.review_state='APPROVED'
         AND d.accepting_requests = true AND d.physical_state='READY'
         AND d.id <> ALL($1::uuid[])
       ORDER BY d.created_at DESC
       LIMIT $2`,
      [[...seen], 3 - rows.length],
    );
    for (const row of fallback.rows) {
      if (!seen.has(row.id)) rows.push(row);
    }
  }

  const versions = await currentConsentVersions();
  // 运营配置（T-13）：联系方式/公告与暂停开关都来自版本化配置；未配置则保持 null/false。
  const publicConfigRow = await query<{ config_json: Record<string, unknown> }>(
    `SELECT config_json FROM policy_versions
     WHERE type='PUBLIC_CONFIG' AND effective_at <= $1 ORDER BY effective_at DESC, created_at DESC LIMIT 1`,
    [now.toISOString()],
  );
  const publicConfigJson = publicConfigRow.rows[0]?.config_json ?? {};
  const operations = await getOperationsStatus(now);
  return {
    featuredDresses: rows.map(toSummary),
    publicConfig: {
      currency: "CNY" as const,
      depositTiersFen: DEFAULT_POLICY.depositTiersFen,
      maxCleaningCapFen: DEFAULT_POLICY.maxCleaningCapFen,
      maxAgreedValueFen: DEFAULT_POLICY.maxAgreedValueFen,
      minBookingLeadDays: DEFAULT_POLICY.minBookingLeadDays,
      maxBookingLeadDays: DEFAULT_POLICY.maxBookingLeadDays,
      maxUseDays: DEFAULT_POLICY.maxUseDays,
      standardShippingPayer: DEFAULT_POLICY.standardShippingPayer,
      policyVersion: versions.BORROW_RULES ?? "v1-draft",
      // 未配置正式联系方式、地址之前不展示，避免编造（PG-13）。
      contact: publicConfigJson.contact ?? null,
      announcement: publicConfigJson.announcement ?? null,
      /** 暂停新申请（AC-104）：页面对新申请给出明确说明；存量履约不受影响。 */
      operationsPaused: operations.pauseNewRequests,
      pauseMessage: operations.pauseNewRequests ? (operations.reason ?? "平台暂停受理新的借用申请。") : null,
      /**
       * 支付渠道模式：production 恒为 "live"（未签约时下单支付接口会显式失败）。
       * 开发/测试为 "mock"，页面必须明确标注“模拟支付”，不能伪装成真实收款。
       */
      paymentsMode: getConfig().isProduction ? ("live" as const) : ("mock" as const),
    },
    howItWorks: HOW_IT_WORKS,
    today: isoDate(now),
  };
}
