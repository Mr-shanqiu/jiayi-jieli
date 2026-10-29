import { query } from "../db/client.ts";
import { writeAudit } from "./audit.ts";

/**
 * 运营开关（T-13）：
 * - 配置以 policy_versions 的新版本落库，生效时间可追溯；旧版本保留。
 * - “暂停新申请”只影响新申请；存量支付确认、归还、退款、申诉都不受影响（AC-104）。
 * - 读取永远取“已到生效时间的最新版本”，避免把未来生效的配置提前打开。
 */

export interface OperationsStatus {
  pauseNewRequests: boolean;
  reason: string | null;
  since: string | null;
  version: string | null;
  effectiveAt: string | null;
}

const DEFAULT_STATUS: OperationsStatus = {
  pauseNewRequests: false,
  reason: null,
  since: null,
  version: null,
  effectiveAt: null,
};

export async function getOperationsStatus(now: Date = new Date()): Promise<OperationsStatus> {
  const result = await query<{ version: string; config_json: Record<string, unknown>; effective_at: Date }>(
    `SELECT version, config_json, effective_at FROM policy_versions
     WHERE type='OPERATIONS' AND effective_at <= $1
     ORDER BY effective_at DESC, created_at DESC LIMIT 1`,
    [now.toISOString()],
  );
  const row = result.rows[0];
  if (!row) return DEFAULT_STATUS;
  const config = row.config_json ?? {};
  return {
    pauseNewRequests: config.pauseNewRequests === true,
    reason: typeof config.reason === "string" ? config.reason : null,
    since: typeof config.since === "string" ? config.since : null,
    version: row.version,
    effectiveAt: new Date(row.effective_at).toISOString(),
  };
}

export async function setOperationsPause(input: {
  actorId: string;
  pauseNewRequests: boolean;
  reason: string;
  now?: Date;
}): Promise<OperationsStatus> {
  const now = input.now ?? new Date();
  const version = `ops-${now.getTime()}`;
  const config = {
    pauseNewRequests: input.pauseNewRequests,
    reason: input.reason,
    since: now.toISOString(),
  };
  await query(
    `INSERT INTO policy_versions (type, version, config_json, effective_at, published_by)
     VALUES ('OPERATIONS',$1,$2,$3,$4)`,
    [version, JSON.stringify(config), now.toISOString(), input.actorId],
  );
  await writeAudit({
    actorId: input.actorId,
    actorType: "STAFF",
    action: "OPERATIONS_PAUSE_CHANGED",
    resourceType: "policy",
    resourceId: version,
    reason: `${input.pauseNewRequests ? "PAUSE" : "RESUME"}:${input.reason}`,
  });
  return getOperationsStatus(now);
}

/** 历史版本（含未来生效），供配置页展示“精确生效时间可追溯”。 */
export async function listOperationsHistory(limit = 20) {
  const result = await query<{ version: string; config_json: Record<string, unknown>; effective_at: Date; created_at: Date }>(
    `SELECT version, config_json, effective_at, created_at FROM policy_versions
     WHERE type='OPERATIONS' ORDER BY created_at DESC LIMIT $1`,
    [Math.min(Math.max(limit, 1), 100)],
  );
  return result.rows.map((row) => ({
    version: row.version,
    pauseNewRequests: row.config_json?.pauseNewRequests === true,
    reason: typeof row.config_json?.reason === "string" ? row.config_json.reason : null,
    effectiveAt: new Date(row.effective_at).toISOString(),
    createdAt: new Date(row.created_at).toISOString(),
  }));
}
