import { randomUUID } from "node:crypto";
import { query } from "./client.ts";

/**
 * 固定窗口限流（数据库实现）。
 * 返回需要等待的秒数；0 表示放行。窗口切换后自动重置计数。
 */
export async function pruneOldRateLimits(scopeKey: string, limit: number, windowSeconds: number): Promise<number> {
  const now = new Date();
  const result = await query<{ count: number; window_start: Date }>(
    `
    INSERT INTO rate_limits (scope_key, window_start, count)
    VALUES ($1, $2, 1)
    ON CONFLICT (scope_key) DO UPDATE SET
      count = CASE
        WHEN rate_limits.window_start <= $2::timestamptz - ($3 || ' seconds')::interval THEN 1
        ELSE rate_limits.count + 1
      END,
      window_start = CASE
        WHEN rate_limits.window_start <= $2::timestamptz - ($3 || ' seconds')::interval THEN $2::timestamptz
        ELSE rate_limits.window_start
      END
    RETURNING count, window_start
    `,
    [scopeKey, now.toISOString(), String(windowSeconds)],
  );
  const row = result.rows[0];
  if (!row) return 0;
  if (row.count > limit) {
    const resetAt = new Date(new Date(row.window_start).getTime() + windowSeconds * 1000);
    return Math.max(1, Math.ceil((resetAt.getTime() - now.getTime()) / 1000));
  }
  return 0;
}

/** 幂等记录：先占位再执行，完成后写入安全响应。 */
export async function claimIdempotency(input: {
  actorScope: string;
  method: string;
  route: string;
  key: string;
  requestHash: string;
  ttlSeconds: number;
}): Promise<
  | { kind: "claimed" }
  | { kind: "replay"; status: number; body: unknown }
  | { kind: "conflict" }
  | { kind: "in_progress" }
> {
  const insert = await query<{ id: string }>(
    `
    INSERT INTO idempotency_records (actor_scope, method, route, key, request_hash, expires_at)
    VALUES ($1,$2,$3,$4,$5, now() + ($6 || ' seconds')::interval)
    ON CONFLICT (actor_scope, method, route, key) DO NOTHING
    RETURNING id
    `,
    [input.actorScope, input.method, input.route, input.key, input.requestHash, String(input.ttlSeconds)],
  );
  if (insert.rowCount === 1) return { kind: "claimed" };
  const existing = await query<{
    request_hash: string;
    status: string;
    response_status: number | null;
    response_safe_json: unknown;
    expires_at: Date;
  }>(
    `SELECT request_hash, status, response_status, response_safe_json, expires_at
     FROM idempotency_records WHERE actor_scope=$1 AND method=$2 AND route=$3 AND key=$4`,
    [input.actorScope, input.method, input.route, input.key],
  );
  const row = existing.rows[0];
  if (!row) return { kind: "claimed" };
  if (new Date(row.expires_at).getTime() < Date.now()) {
    await query(
      `UPDATE idempotency_records SET status='IN_PROGRESS', request_hash=$2, response_status=NULL,
       response_safe_json=NULL, created_at=now(), expires_at=now()+($3 || ' seconds')::interval
       WHERE actor_scope=$1 AND method=$2 AND route=$3 AND key=$4`,
      [input.actorScope, input.method, input.route, input.key, input.requestHash, String(input.ttlSeconds)],
    );
    return { kind: "claimed" };
  }
  if (row.request_hash !== input.requestHash) return { kind: "conflict" };
  if (row.status === "COMPLETED") {
    return { kind: "replay", status: row.response_status ?? 200, body: row.response_safe_json };
  }
  return { kind: "in_progress" };
}

export async function completeIdempotency(input: {
  actorScope: string;
  method: string;
  route: string;
  key: string;
  status: number;
  body: unknown;
}): Promise<void> {
  await query(
    `UPDATE idempotency_records SET status='COMPLETED', response_status=$5, response_safe_json=$6
     WHERE actor_scope=$1 AND method=$2 AND route=$3 AND key=$4`,
    [input.actorScope, input.method, input.route, input.key, input.status, JSON.stringify(input.body)],
  );
}

export function idempotencyKey(): string {
  return randomUUID();
}
