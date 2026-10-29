import { query } from "../db/client.ts";
import type { PoolClient } from "pg";

/**
 * 审计日志：追加写入，默认不保存完整 PII。
 * 敏感读取（如地址、手机号）必须以 sensitiveAccess=true 记录。
 */
export async function writeAudit(
  input: {
    actorId: string | null;
    actorType: "USER" | "STAFF" | "SYSTEM" | "ANONYMOUS";
    action: string;
    resourceType?: string;
    resourceId?: string;
    reason?: string;
    requestId?: string;
    sensitiveAccess?: boolean;
    ipHash?: string;
    beforeDigest?: string;
    afterDigest?: string;
  },
  client?: PoolClient,
): Promise<void> {
  const exec = client ? client.query.bind(client) : query;
  await exec(
    `INSERT INTO audit_logs
      (actor_id, actor_type, action, resource_type, resource_id, reason, before_digest, after_digest,
       request_id, sensitive_access, ip_hash)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      input.actorId,
      input.actorType,
      input.action,
      input.resourceType ?? null,
      input.resourceId ?? null,
      input.reason ?? null,
      input.beforeDigest ?? null,
      input.afterDigest ?? null,
      input.requestId ?? null,
      input.sensitiveAccess ?? false,
      input.ipHash ?? null,
    ],
  );
}

/** 事务内写 outbox，与业务状态同事务提交（AC-109）。 */
export async function enqueueOutbox(
  client: PoolClient,
  input: { eventKey: string; eventType: string; payload: Record<string, unknown>; availableAt?: Date },
): Promise<void> {
  await client.query(
    `INSERT INTO outbox (event_key, event_type, payload, available_at)
     VALUES ($1,$2,$3,$4) ON CONFLICT (event_key) DO NOTHING`,
    [input.eventKey, input.eventType, JSON.stringify(input.payload), (input.availableAt ?? new Date()).toISOString()],
  );
}
