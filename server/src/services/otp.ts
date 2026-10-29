import { randomUUID } from "node:crypto";
import { query, withTransaction } from "../db/client.ts";
import { AppError } from "../http/errors.ts";
import { hashOtpCode, hashIp, encryptPhone, randomOtpCode, safeEqualHex } from "../crypto/keys.ts";
import { phoneLookupHmac } from "../crypto/keys.ts";
import { OTP_POLICY } from "../../../shared/protocol.ts";
import { addSeconds, nowIso, systemClock, type Clock } from "../util/time.ts";
import { pruneOldRateLimits } from "../db/rateLimit.ts";
import { getSmsProvider } from "../providers/sms.ts";

/**
 * 验证码挑战。
 * 安全要点：
 * - 只存 code 的 HMAC；一次使用；错误次数原子递增。
 * - 发送上限先于供应商调用，超限不触发短信。
 * - 对外错误统一，不暴露手机号是否注册。
 */
export async function requestOtp(input: {
  phone: string;
  purpose: "LOGIN" | "REAUTH" | "CHANGE_PHONE_OLD" | "CHANGE_PHONE_NEW";
  ip?: string;
  clock?: Clock;
}): Promise<{ challengeId: string; expiresAt: string; resendAt: string }> {
  const clock = input.clock ?? systemClock;
  const now = clock.now();
  const lookup = phoneLookupHmac(input.phone);
  const ipHash = input.ip ? hashIp(input.ip) : null;

  const waitPhone = await pruneOldRateLimits(
    `otp:phone:hour:${lookup}`,
    OTP_POLICY.maxPerPhonePerHour,
    3600,
  );
  if (waitPhone > 0) throw new AppError("RATE_LIMITED", { retryAfterSeconds: Math.ceil(waitPhone) });
  const waitDay = await pruneOldRateLimits(`otp:phone:day:${lookup}`, OTP_POLICY.maxPerPhonePerDay, 86_400);
  if (waitDay > 0) throw new AppError("RATE_LIMITED", { retryAfterSeconds: Math.ceil(waitDay) });
  if (ipHash) {
    const waitIp = await pruneOldRateLimits(`otp:ip:hour:${ipHash}`, OTP_POLICY.maxPerIpPerHour, 3600);
    if (waitIp > 0) throw new AppError("RATE_LIMITED", { retryAfterSeconds: Math.ceil(waitIp) });
  }

  // 重发间隔：以最近一条挑战的创建时间为准，检查在供应商调用之前。
  const last = await query<{ created_at: Date }>(
    `SELECT created_at FROM otp_challenges
     WHERE phone_lookup_hmac=$1 AND purpose=$2 AND created_at > $3
     ORDER BY created_at DESC LIMIT 1`,
    [lookup, input.purpose, new Date(now.getTime() - OTP_POLICY.resendIntervalSeconds * 1000).toISOString()],
  );
  if (last.rowCount) {
    const elapsed = Math.floor((now.getTime() - new Date(last.rows[0]!.created_at).getTime()) / 1000);
    throw new AppError("RATE_LIMITED", {
      message: "发送过于频繁，请稍后再试。",
      retryAfterSeconds: Math.max(1, OTP_POLICY.resendIntervalSeconds - elapsed),
    });
  }

  const challengeId = randomUUID();
  const code = randomOtpCode();
  const expiresAt = addSeconds(now, OTP_POLICY.ttlSeconds);
  const resendAt = addSeconds(now, OTP_POLICY.resendIntervalSeconds);

  await query(
    `INSERT INTO otp_challenges
      (id, phone_lookup_hmac, phone_ciphertext, code_hash, purpose, ip_hash, expires_at, max_attempts, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      challengeId,
      lookup,
      encryptPhone(input.phone),
      hashOtpCode(challengeId, code),
      input.purpose,
      ipHash,
      expiresAt.toISOString(),
      OTP_POLICY.maxAttempts,
      now.toISOString(),
    ],
  );

  const provider = getSmsProvider();
  let delivered = false;
  try {
    const result = await provider.sendOtp({ phone: input.phone, code, purpose: input.purpose, challengeId });
    delivered = result.delivered;
  } catch {
    delivered = false;
  }
  await query(`UPDATE otp_challenges SET delivery_status=$2 WHERE id=$1`, [
    challengeId,
    delivered ? "SENT" : "FAILED",
  ]);
  if (!delivered) {
    throw new AppError("PROVIDER_UNAVAILABLE", { message: "验证码发送暂不可用，请稍后再试。", retryable: true });
  }

  return { challengeId, expiresAt: expiresAt.toISOString(), resendAt: resendAt.toISOString() };
}

export interface ConsumedChallenge {
  id: string;
  lookup: string;
  purpose: string;
}

/**
 * 校验并消费挑战。所有失败都返回同一错误，避免枚举。
 * 使用行锁保证并发下只能消费一次。
 */
export async function consumeOtp(input: {
  challengeId: string;
  code: string;
  purpose: string;
  expectedLookup?: string;
  clock?: Clock;
}): Promise<ConsumedChallenge> {
  const clock = input.clock ?? systemClock;
  const now = clock.now();
  const outcome = await withTransaction(async (client) => {
    const found = await client.query<{
      id: string;
      phone_lookup_hmac: string;
      code_hash: string;
      purpose: string;
      expires_at: Date;
      attempts: number;
      max_attempts: number;
      consumed_at: Date | null;
    }>(`SELECT * FROM otp_challenges WHERE id=$1 FOR UPDATE`, [input.challengeId]);
    const row = found.rows[0];
    if (!row) return null;
    if (row.purpose !== input.purpose) return null;
    if (input.expectedLookup && row.phone_lookup_hmac !== input.expectedLookup) return null;
    if (row.consumed_at) return null;
    if (new Date(row.expires_at).getTime() <= now.getTime()) return null;
    if (row.attempts >= row.max_attempts) return null;

    const actual = hashOtpCode(input.challengeId, input.code);
    if (!safeEqualHex(row.code_hash, actual)) {
      // 错误次数必须在事务内提交，否则回滚会让 5 次作废规则失效。
      await client.query(`UPDATE otp_challenges SET attempts = attempts + 1 WHERE id=$1`, [input.challengeId]);
      return null;
    }
    await client.query(
      `UPDATE otp_challenges SET consumed_at=$2 WHERE id=$1 AND consumed_at IS NULL`,
      [input.challengeId, now.toISOString()],
    );
    await client.query(`DELETE FROM otp_challenges WHERE expires_at < now() - interval '1 day'`);
    return { id: row.id, lookup: row.phone_lookup_hmac, purpose: row.purpose };
  });
  if (!outcome) {
    throw new AppError("VALIDATION_FAILED", { fieldErrors: { code: "验证码不正确或已失效。" } });
  }
  return outcome;
}

/** 测试辅助：读取挑战的当前状态时不返回验证码。 */
export async function otpChallengeState(challengeId: string): Promise<{
  attempts: number;
  consumed: boolean;
  delivery: string;
} | null> {
  const result = await query<{ attempts: number; consumed_at: Date | null; delivery_status: string }>(
    `SELECT attempts, consumed_at, delivery_status FROM otp_challenges WHERE id=$1`,
    [challengeId],
  );
  const row = result.rows[0];
  if (!row) return null;
  return { attempts: row.attempts, consumed: !!row.consumed_at, delivery: row.delivery_status };
}

export function otpNow(clock: Clock = systemClock): string {
  return nowIso(clock);
}
