import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { query } from "../db/client.ts";
import { hashToken, randomToken, safeEqualHex, sha256Hex } from "../crypto/keys.ts";
import { SESSION_POLICY } from "../../../shared/protocol.ts";
import { addSeconds, systemClock, type Clock } from "../util/time.ts";
import { enqueueOutbox } from "./audit.ts";

/**
 * 会话：只存令牌摘要；令牌与 CSRF 令牌配对签发。
 * - 闲置 7 天 / 绝对 30 天过期。
 * - 退出仅撤销当前会话；退出全部撤销该用户全部会话。
 * - 运营会话 8 小时由 staff 守卫另行限制。
 */
export interface SessionRecord {
  id: string;
  userId: string;
  tokenHash: string;
  csrfSecretHash: string;
  expiresAt: Date;
  absoluteExpiresAt: Date;
  lastSeenAt: Date;
  recentAuthAt: Date | null;
  staffAssuranceAt: Date | null;
  revokedAt: Date | null;
}

export interface IssuedSession {
  token: string;
  csrfToken: string;
  sessionId: string;
  expiresAt: Date;
  absoluteExpiresAt: Date;
}

export async function issueSession(
  client: PoolClient,
  input: {
    userId: string;
    deviceLabel?: string | null;
    userAgentHash?: string | null;
    ipHash?: string | null;
    familyId?: string;
    clock?: Clock;
  },
): Promise<IssuedSession> {
  const clock = input.clock ?? systemClock;
  const now = clock.now();
  const token = randomToken(32);
  const csrfToken = randomToken(24);
  const expiresAt = addSeconds(now, SESSION_POLICY.idleSeconds);
  const absoluteExpiresAt = addSeconds(now, SESSION_POLICY.absoluteSeconds);
  const id = randomUUID();
  await client.query(
    `INSERT INTO sessions
      (id, user_id, family_id, token_hash, csrf_secret_hash, expires_at, absolute_expires_at,
       last_seen_at, device_label, user_agent_hash, ip_hash)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      id,
      input.userId,
      input.familyId ?? randomUUID(),
      hashToken(token),
      sha256Hex(csrfToken),
      expiresAt.toISOString(),
      absoluteExpiresAt.toISOString(),
      now.toISOString(),
      input.deviceLabel ?? null,
      input.userAgentHash ?? null,
      input.ipHash ?? null,
    ],
  );
  return { token, csrfToken, sessionId: id, expiresAt, absoluteExpiresAt };
}

/** 滑动续期：闲置到期顺延，但不超过绝对到期。 */
async function touchSession(session: SessionRecord, now: Date): Promise<Date> {
  const extended = addSeconds(now, SESSION_POLICY.idleSeconds);
  const next = extended.getTime() < session.absoluteExpiresAt.getTime() ? extended : session.absoluteExpiresAt;
  await query(`UPDATE sessions SET last_seen_at=$2, expires_at=$3 WHERE id=$1`, [
    session.id,
    now.toISOString(),
    next.toISOString(),
  ]);
  return next;
}

export async function findSessionByToken(token: string, clock: Clock = systemClock): Promise<SessionRecord | null> {
  const now = clock.now();
  const result = await query<{
    id: string;
    user_id: string;
    token_hash: string;
    csrf_secret_hash: string;
    expires_at: Date;
    absolute_expires_at: Date;
    last_seen_at: Date;
    recent_auth_at: Date | null;
    staff_assurance_at: Date | null;
    revoked_at: Date | null;
  }>(
    `SELECT id, user_id, token_hash, csrf_secret_hash, expires_at, absolute_expires_at, last_seen_at,
            recent_auth_at, staff_assurance_at, revoked_at
     FROM sessions WHERE token_hash=$1`,
    [hashToken(token)],
  );
  const row = result.rows[0];
  if (!row) return null;
  if (row.revoked_at) return null;
  if (new Date(row.absolute_expires_at).getTime() <= now.getTime()) return null;
  if (new Date(row.expires_at).getTime() <= now.getTime()) return null;
  const session: SessionRecord = {
    id: row.id,
    userId: row.user_id,
    tokenHash: row.token_hash,
    csrfSecretHash: row.csrf_secret_hash,
    expiresAt: new Date(row.expires_at),
    absoluteExpiresAt: new Date(row.absolute_expires_at),
    lastSeenAt: new Date(row.last_seen_at),
    recentAuthAt: row.recent_auth_at ? new Date(row.recent_auth_at) : null,
    staffAssuranceAt: row.staff_assurance_at ? new Date(row.staff_assurance_at) : null,
    revokedAt: null,
  };
  // 频繁续期会放大写入；每次访问间隔不足 60 秒时跳过。
  if (now.getTime() - session.lastSeenAt.getTime() > 60_000) {
    await touchSession(session, now);
  }
  return session;
}

export function verifyCsrf(session: SessionRecord, csrfToken: string | null): boolean {
  if (!csrfToken) return false;
  return safeEqualHex(sha256Hex(csrfToken), session.csrfSecretHash);
}

/** 轮换 CSRF 令牌：旧令牌立即失效，会话保持。 */
export async function setCsrfToken(sessionId: string, csrfToken: string): Promise<void> {
  await query(`UPDATE sessions SET csrf_secret_hash=$2 WHERE id=$1`, [sessionId, sha256Hex(csrfToken)]);
}

export async function markRecentAuth(sessionId: string, clock: Clock = systemClock): Promise<void> {
  await query(`UPDATE sessions SET recent_auth_at=$2 WHERE id=$1`, [sessionId, clock.now().toISOString()]);
}

export async function revokeSession(sessionId: string): Promise<void> {
  await query(`UPDATE sessions SET revoked_at=now() WHERE id=$1 AND revoked_at IS NULL`, [sessionId]);
}

export async function revokeAllSessions(userId: string, exceptSessionId?: string): Promise<number> {
  const result = await query(
    `UPDATE sessions SET revoked_at=now()
     WHERE user_id=$1 AND revoked_at IS NULL AND ($2::uuid IS NULL OR id <> $2::uuid)`,
    [userId, exceptSessionId ?? null],
  );
  return result.rowCount ?? 0;
}

export function isRecentAuth(session: SessionRecord, clock: Clock = systemClock): boolean {
  if (!session.recentAuthAt) return false;
  return clock.now().getTime() - session.recentAuthAt.getTime() <= SESSION_POLICY.recentAuthSeconds * 1000;
}

export async function listSessions(userId: string, currentSessionId: string) {
  const result = await query<{
    id: string;
    device_label: string | null;
    last_seen_at: Date;
    created_at: Date;
    expires_at: Date;
    current: boolean;
  }>(
    `SELECT id, device_label, last_seen_at, created_at, expires_at, (id = $2) AS current
     FROM sessions
     WHERE user_id=$1 AND revoked_at IS NULL AND expires_at > now() AND absolute_expires_at > now()
     ORDER BY last_seen_at DESC
     LIMIT 50`,
    [userId, currentSessionId],
  );
  return result.rows;
}

export function deviceLabelFrom(userAgent: string | undefined): string | null {
  if (!userAgent) return null;
  const ua = userAgent.toLowerCase();
  const platform = ua.includes("iphone")
    ? "iPhone"
    : ua.includes("ipad")
      ? "iPad"
      : ua.includes("android")
        ? "Android"
        : ua.includes("mac os")
          ? "Mac"
          : ua.includes("windows")
            ? "Windows"
            : "未知设备";
  const browser = ua.includes("edg/")
    ? "Edge"
    : ua.includes("chrome/") && !ua.includes("chromium")
      ? "Chrome"
      : ua.includes("safari/") && !ua.includes("chrome")
        ? "Safari"
        : ua.includes("firefox/")
          ? "Firefox"
          : "浏览器";
  return `${platform} · ${browser}`;
}

/** 登录安全通知：写入 outbox 与站内通知，同一事件去重。 */
export async function enqueueSecurityNotice(
  client: PoolClient,
  input: { userId: string; eventKey: string; title: string; body: string },
): Promise<void> {
  await client.query(
    `INSERT INTO notifications (user_id, event_key, type, title, safe_body, target_path)
     VALUES ($1,$2,'ACCOUNT_SECURITY',$3,$4,'/me/security')
     ON CONFLICT (user_id, event_key) DO NOTHING`,
    [input.userId, input.eventKey, input.title, input.body],
  );
  await enqueueOutbox(client, {
    eventKey: `notice:${input.eventKey}`,
    eventType: "NOTIFICATION_CREATED",
    payload: { userId: input.userId, eventKey: input.eventKey },
  });
}
