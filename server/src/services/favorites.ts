import { query } from "../db/client.ts";
import { AppError } from "../http/errors.ts";
import { cityNameOf } from "../../../shared/cities.ts";
import { writeAudit } from "./audit.ts";

/**
 * 收藏与举报。
 * - 收藏幂等：重复 PUT/DELETE 不报错，也不产生重复行。
 * - 收藏列表包含已下架条目并标“暂不可借”，不隐藏历史（PG-12）。
 * - 举报只记录，不向被举报者暴露举报人身份。
 */

export async function addFavorite(userId: string, dressId: string): Promise<void> {
  const dress = await query<{ id: string }>(`SELECT id FROM dresses WHERE id=$1`, [dressId]);
  if (!dress.rowCount) throw new AppError("RESOURCE_NOT_FOUND");
  await query(
    `INSERT INTO favorites (user_id, dress_id) VALUES ($1,$2) ON CONFLICT (user_id, dress_id) DO NOTHING`,
    [userId, dressId],
  );
}

export async function removeFavorite(userId: string, dressId: string): Promise<void> {
  await query(`DELETE FROM favorites WHERE user_id=$1 AND dress_id=$2`, [userId, dressId]);
}

export async function listFavorites(userId: string, opts: { cursor?: string; limit: number }) {
  const params: unknown[] = [userId];
  const where = [`f.user_id = $1`];
  if (opts.cursor) {
    const decoded = decodeFavoriteCursor(opts.cursor);
    params.push(decoded.createdAt, decoded.dressId);
    where.push(`(f.created_at, f.dress_id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
  }
  params.push(opts.limit + 1);
  const rows = await query<{
    dress_id: string;
    created_at: Date;
    title: string | null;
    city_code: string | null;
    size_labels: string[] | null;
    cleaning_cap_fen: string | null;
    deposit_fen: string | null;
    photo_asset_ids: string[] | null;
    accepting_requests: boolean | null;
    archived_at: Date | null;
    approved_revision_id: string | null;
  }>(
    `SELECT f.dress_id, f.created_at,
            ar.title, ar.city_code, ar.size_labels, ar.cleaning_cap_fen, ar.deposit_fen, ar.photo_asset_ids,
            d.accepting_requests, d.archived_at, d.approved_revision_id
     FROM favorites f
     JOIN dresses d ON d.id = f.dress_id
     LEFT JOIN dress_revisions ar ON ar.id = d.approved_revision_id
     WHERE ${where.join(" AND ")}
     ORDER BY f.created_at DESC, f.dress_id DESC
     LIMIT $${params.length}`,
    params,
  );
  const hasMore = rows.rows.length > opts.limit;
  const page = hasMore ? rows.rows.slice(0, opts.limit) : rows.rows;
  const last = page[page.length - 1];
  return {
    items: page.map((row) => {
      const borrowable =
        !!row.approved_revision_id && !row.archived_at && !!row.accepting_requests && !!row.title;
      return {
        dressId: row.dress_id,
        title: row.title ?? "这件嫁衣已下架",
        cityCode: row.city_code,
        cityName: cityNameOf(row.city_code),
        sizeLabels: row.size_labels ?? [],
        coverUrl: row.photo_asset_ids?.[0] ? `/api/v1/uploads/${row.photo_asset_ids[0]}/file` : null,
        cleaningCapFen: row.cleaning_cap_fen === null ? null : Number(row.cleaning_cap_fen),
        depositFen: row.deposit_fen === null ? null : Number(row.deposit_fen),
        borrowable,
        unavailableLabel: borrowable ? null : "暂不可借",
        favoritedAt: new Date(row.created_at).toISOString(),
      };
    }),
    nextCursor:
      hasMore && last
        ? encodeFavoriteCursor({ createdAt: new Date(last.created_at).toISOString(), dressId: last.dress_id })
        : null,
  };
}

function encodeFavoriteCursor(payload: { createdAt: string; dressId: string }): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeFavoriteCursor(value: string): { createdAt: string; dressId: string } {
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (typeof parsed?.createdAt !== "string" || typeof parsed?.dressId !== "string") throw new Error("bad");
    return parsed;
  } catch {
    throw new AppError("VALIDATION_FAILED", { fieldErrors: { cursor: "分页标识无效。" } });
  }
}

export async function createReport(input: {
  reporterId: string;
  dressId?: string;
  orderId?: string;
  reasonCode: string;
  text?: string;
  requestId?: string;
}) {
  if (!input.dressId && !input.orderId) {
    throw new AppError("VALIDATION_FAILED", { fieldErrors: { dressId: "请选择要举报的内容。" } });
  }
  const inserted = await query<{ id: string }>(
    `INSERT INTO content_reports (reporter_id, dress_id, order_id, reason_code, text)
     VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [input.reporterId, input.dressId ?? null, input.orderId ?? null, input.reasonCode, input.text?.trim() || null],
  );
  await writeAudit({
    actorId: input.reporterId,
    actorType: "USER",
    action: "CONTENT_REPORTED",
    resourceType: "content_report",
    resourceId: inserted.rows[0]!.id,
    requestId: input.requestId,
    // 举报人身份只进审计，不进面向被举报者的任何接口。
    reason: input.reasonCode,
  });
  return { caseId: inserted.rows[0]!.id };
}
