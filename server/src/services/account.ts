import type { PoolClient } from "pg";
import { query, withTransaction } from "../db/client.ts";
import { AppError } from "../http/errors.ts";
import { encryptPhone, decryptPhone, phoneLookupHmac, randomToken, safeEqualHex, sha256Hex } from "../crypto/keys.ts";
import { consumeOtp } from "./otp.ts";
import { issueSession, revokeAllSessions, type IssuedSession } from "./session.ts";
import { enqueueOutbox, writeAudit } from "./audit.ts";
import { systemClock, type Clock } from "../util/time.ts";
import { CONSENT_TYPES, STAFF_ROLES, type StaffRole } from "../../../shared/enums.ts";

/**
 * 账号用例：
 * - 首次登录创建用户并记录成人声明、协议版本；失败可重试，不留半注册账号。
 * - 同号码不重复创建；已消费验证码不可重用。
 * - 手机号密文 + 查找 HMAC。
 */

export interface PublicUser {
  id: string;
  nickname: string;
  cityCode: string | null;
  status: string;
  version: number;
  roles: StaffRole[];
  avatarUrl: string | null;
  createdAt: string;
  phoneMasked: string;
}

export interface LoginResult {
  user: PublicUser;
  session: IssuedSession;
  created: boolean;
  csrfToken: string;
}

const CONSENT_DOC_DEFAULT: Record<string, string> = {
  USER_AGREEMENT: "v1-draft",
  PRIVACY_POLICY: "v1-draft",
  BORROW_RULES: "v1-draft",
};

export async function currentConsentVersions(): Promise<Record<string, string>> {
  const result = await query<{ document_type: string; version: string }>(
    `SELECT DISTINCT ON (document_type) document_type, version
     FROM consent_documents ORDER BY document_type, effective_at DESC`,
  );
  const versions: Record<string, string> = { ...CONSENT_DOC_DEFAULT };
  for (const row of result.rows) versions[row.document_type] = row.version;
  return versions;
}

export async function findUserByPhone(phone: string, client?: PoolClient) {
  const exec = client ? client.query.bind(client) : query;
  const result = await exec<{
    id: string;
    phone_ciphertext: string;
    nickname: string;
    city_code: string | null;
    status: string;
    version: number;
    avatar_asset_id: string | null;
    created_at: Date;
  }>(`SELECT * FROM users WHERE phone_lookup_hmac=$1`, [phoneLookupHmac(phone)]);
  return result.rows[0] ?? null;
}

export async function userRoles(userId: string): Promise<StaffRole[]> {
  const result = await query<{ role: StaffRole }>(
    `SELECT role FROM staff_roles WHERE user_id=$1 AND revoked_at IS NULL ORDER BY granted_at`,
    [userId],
  );
  return result.rows.map((row) => row.role);
}

export function maskPhone(phone: string): string {
  return `${phone.slice(0, 3)}****${phone.slice(-4)}`;
}

export function toPublicUser(
  row: {
    id: string;
    phone_ciphertext: string;
    nickname: string;
    city_code: string | null;
    status: string;
    version: number;
    avatar_asset_id: string | null;
    created_at: Date;
  },
  roles: StaffRole[],
): PublicUser {
  let masked = "";
  try {
    masked = maskPhone(decryptPhone(row.phone_ciphertext));
  } catch {
    masked = "****";
  }
  return {
    id: row.id,
    nickname: row.nickname,
    cityCode: row.city_code,
    status: row.status,
    version: Number(row.version),
    roles,
    avatarUrl: row.avatar_asset_id ? `/api/v1/uploads/${row.avatar_asset_id}` : null,
    createdAt: new Date(row.created_at).toISOString(),
    phoneMasked: masked,
  };
}

export async function loginWithOtp(input: {
  challengeId: string;
  code: string;
  adultDeclared: boolean;
  agreementVersions: { USER_AGREEMENT: string; PRIVACY_POLICY: string; BORROW_RULES?: string };
  nickname?: string;
  ip?: string;
  deviceLabel?: string | null;
  userAgentHash?: string | null;
  clock?: Clock;
}): Promise<LoginResult> {
  const clock = input.clock ?? systemClock;
  if (!input.adultDeclared) {
    throw new AppError("ADULT_DECLARATION_REQUIRED", {
      fieldErrors: { adultDeclared: "需要确认已年满 18 周岁。" },
    });
  }
  const required = await currentConsentVersions();
  for (const type of ["USER_AGREEMENT", "PRIVACY_POLICY"] as const) {
    const supplied = input.agreementVersions[type];
    if (!supplied || supplied !== required[type]) {
      throw new AppError("AGREEMENT_CONSENT_REQUIRED", {
        fieldErrors: { [`agreementVersions.${type}`]: "需要同意当前版本的用户协议与隐私政策。" },
      });
    }
  }

  // 先判定是否需要昵称，再消费验证码：首次注册缺少昵称时不能把用户卡在“验证码已用”状态。
  if (!input.nickname || input.nickname.trim().length < 2) {
    const pending = await pendingPhoneForChallenge(input.challengeId);
    if (pending) {
      const existingUser = await findUserByPhone(pending);
      if (!existingUser) {
        throw new AppError("VALIDATION_FAILED", {
          fieldErrors: { nickname: "首次登录需要填写 2–30 字的昵称。" },
        });
      }
    }
  }

  const consumed = await consumeOtp({
    challengeId: input.challengeId,
    code: input.code,
    purpose: "LOGIN",
    clock,
  });
  const phone = await phoneFromLookup(consumed.lookup);
  if (!phone) throw new AppError("VALIDATION_FAILED", { fieldErrors: { code: "验证码不正确或已失效。" } });
  return withTransaction(async (client) => {
    const existing = await findUserByPhone(phone, client);
    let userId: string;
    let created = false;
    const now = clock.now();

    if (existing) {
      if (existing.status === "ANONYMIZED") {
        throw new AppError("ACCOUNT_RESTRICTED", { message: "该账号已注销，无法登录。" });
      }
      userId = existing.id;
      await client.query(`UPDATE users SET updated_at=$2 WHERE id=$1`, [userId, now.toISOString()]);
    } else {
      const nickname = input.nickname?.trim();
      if (!nickname || nickname.length < 2) {
        throw new AppError("VALIDATION_FAILED", {
          fieldErrors: { nickname: "首次登录需要填写 2–30 字的昵称。" },
        });
      }
      created = true;
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO users (phone_ciphertext, phone_lookup_hmac, nickname, adult_declared_at, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$5) RETURNING id`,
        [encryptPhone(phone), phoneLookupHmac(phone), nickname, now.toISOString(), now.toISOString()],
      );
      userId = inserted.rows[0]!.id;
      await client.query(
        `INSERT INTO notifications (user_id, event_key, type, title, safe_body, target_path)
         VALUES ($1,$2,'ACCOUNT_WELCOME','欢迎来到嫁衣接力','你可以借用嫁衣，也可以分享自己的那件。','/me')
         ON CONFLICT (user_id, event_key) DO NOTHING`,
        [userId, `welcome:${userId}`],
      );
      await enqueueOutbox(client, {
        eventKey: `welcome:${userId}`,
        eventType: "ACCOUNT_CREATED",
        payload: { userId },
      });
    }

    for (const type of CONSENT_TYPES) {
      const version = type === "BORROW_RULES" ? input.agreementVersions.BORROW_RULES : input.agreementVersions[type];
      if (!version) continue;
      const exists = await client.query(
        `SELECT 1 FROM consents WHERE user_id=$1 AND document_type=$2 AND document_version=$3 LIMIT 1`,
        [userId, type, version],
      );
      if (!exists.rowCount) {
        await client.query(
          `INSERT INTO consents (user_id, document_type, document_version, accepted_at, context)
           VALUES ($1,$2,$3,$4,'REGISTER')`,
          [userId, type, version, now.toISOString()],
        );
      }
    }

    const session = await issueSession(client, {
      userId,
      deviceLabel: input.deviceLabel ?? null,
      userAgentHash: input.userAgentHash ?? null,
      ipHash: input.ip ?? null,
      clock,
    });
    await client.query(`UPDATE sessions SET recent_auth_at=$2 WHERE id=$1`, [session.sessionId, now.toISOString()]);

    await writeAudit(
      {
        actorId: userId,
        actorType: "USER",
        action: created ? "ACCOUNT_CREATED" : "LOGIN",
        resourceType: "user",
        resourceId: userId,
      },
      client,
    );

    const row = (await findUserByPhone(phone, client))!;
    const roles = await client
      .query<{ role: StaffRole }>(`SELECT role FROM staff_roles WHERE user_id=$1 AND revoked_at IS NULL`, [userId])
      .then((r) => r.rows.map((x) => x.role));
    return { user: toPublicUser(row, roles), session, created, csrfToken: session.csrfToken };
  });
}

async function pendingPhoneForChallenge(challengeId: string): Promise<string | null> {
  const result = await query<{ phone_ciphertext: string | null }>(
    `SELECT phone_ciphertext FROM otp_challenges WHERE id=$1`,
    [challengeId],
  );
  const row = result.rows[0];
  if (!row?.phone_ciphertext) return null;
  return decryptPhone(row.phone_ciphertext);
}

/**
 * 由查找 HMAC 反查手机号：挑战只保存 HMAC，无法反推；
 * 因此挑战创建时需保存密文。见 008 迁移 otp.phone_ciphertext。
 */
async function phoneFromLookup(lookup: string): Promise<string | null> {  const result = await query<{ phone_ciphertext: string }>(
    `SELECT phone_ciphertext FROM otp_challenges WHERE phone_lookup_hmac=$1 AND phone_ciphertext IS NOT NULL
     ORDER BY created_at DESC LIMIT 1`,
    [lookup],
  );
  const row = result.rows[0];
  if (!row) return null;
  return decryptPhone(row.phone_ciphertext);
}

export async function getUserPublic(userId: string): Promise<PublicUser> {
  const result = await query<{
    id: string;
    phone_ciphertext: string;
    nickname: string;
    city_code: string | null;
    status: string;
    version: number;
    avatar_asset_id: string | null;
    created_at: Date;
  }>(`SELECT * FROM users WHERE id=$1`, [userId]);
  const row = result.rows[0];
  if (!row) throw new AppError("RESOURCE_NOT_FOUND");
  return toPublicUser(row, await userRoles(userId));
}

export async function isStaff(userId: string): Promise<boolean> {
  const roles = await userRoles(userId);
  return roles.some((role) => (STAFF_ROLES as readonly string[]).includes(role));
}

/** 换号：新旧两个挑战都必须在同一事务中消费，任一失败整体回滚。 */
export async function changePhone(input: {
  userId: string;
  oldChallengeId: string;
  oldCode: string;
  newChallengeId: string;
  newCode: string;
  currentSessionId: string;
  clock?: Clock;
}): Promise<void> {
  const clock = input.clock ?? systemClock;
  const current = await query<{ phone_ciphertext: string }>(`SELECT phone_ciphertext FROM users WHERE id=$1`, [
    input.userId,
  ]);
  if (!current.rowCount) throw new AppError("RESOURCE_NOT_FOUND");
  const oldPhone = decryptPhone(current.rows[0]!.phone_ciphertext);
  const oldLookup = phoneLookupHmac(oldPhone);

  const consumedOld = await consumeOtp({
    challengeId: input.oldChallengeId,
    code: input.oldCode,
    purpose: "CHANGE_PHONE_OLD",
    expectedLookup: oldLookup,
    clock,
  });
  const newChallenge = await query<{ phone_lookup_hmac: string; phone_ciphertext: string | null }>(
    `SELECT phone_lookup_hmac, phone_ciphertext FROM otp_challenges WHERE id=$1`,
    [input.newChallengeId],
  );
  const newRow = newChallenge.rows[0];
  if (!newRow?.phone_ciphertext) {
    throw new AppError("VALIDATION_FAILED", { fieldErrors: { newCode: "验证码不正确或已失效。" } });
  }
  const newPhone = decryptPhone(newRow.phone_ciphertext);
  const consumedNew = await consumeOtp({
    challengeId: input.newChallengeId,
    code: input.newCode,
    purpose: "CHANGE_PHONE_NEW",
    expectedLookup: newRow.phone_lookup_hmac,
    clock,
  });
  void consumedOld;

  await withTransaction(async (client) => {
    const duplicate = await client.query(`SELECT 1 FROM users WHERE phone_lookup_hmac=$1 AND id<>$2`, [
      consumedNew.lookup,
      input.userId,
    ]);
    if (duplicate.rowCount) {
      throw new AppError("VALIDATION_FAILED", { fieldErrors: { newCode: "该号码无法用于换绑。" } });
    }
    await client.query(`UPDATE users SET phone_ciphertext=$2, phone_lookup_hmac=$3, updated_at=now() WHERE id=$1`, [
      input.userId,
      encryptPhone(newPhone),
      consumedNew.lookup,
    ]);
    await client.query(`UPDATE sessions SET revoked_at=now() WHERE user_id=$1 AND id<>$2 AND revoked_at IS NULL`, [
      input.userId,
      input.currentSessionId,
    ]);
    await writeAudit(
      {
        actorId: input.userId,
        actorType: "USER",
        action: "PHONE_CHANGED",
        resourceType: "user",
        resourceId: input.userId,
        sensitiveAccess: true,
      },
      client,
    );
  });
}

/** 注销/恢复申请：有存量义务时保留申请并说明阻断项，不删除订单。 */
export async function createAccountRequest(input: {
  userId: string;
  type: "RECOVERY" | "DELETE";
  reason: string;
}): Promise<{ caseId: string; state: string; blockingItems: string[] }> {
  return withTransaction(async (client) => {
    const blocking: string[] = [];
    if (input.type === "DELETE") {
      const active = await client.query<{ count: string }>(
        `SELECT count(*) FROM orders WHERE (borrower_id=$1 OR owner_id=$1)
         AND state IN ('REQUESTED','AWAITING_PAYMENT','CONFIRMED','OUTBOUND','IN_USE','RETURNING','INSPECTING','CLEANING')`,
        [input.userId],
      );
      if (Number(active.rows[0]?.count ?? 0) > 0) blocking.push("存在未完成的借用或出借订单");
      const refunds = await client.query<{ count: string }>(
        `SELECT count(*) FROM refunds r JOIN orders o ON o.id=r.order_id
         WHERE (o.borrower_id=$1 OR o.owner_id=$1) AND r.state IN ('REQUESTED','PROCESSING','FAILED','UNKNOWN')`,
        [input.userId],
      );
      if (Number(refunds.rows[0]?.count ?? 0) > 0) blocking.push("存在处理中的退款");
    }
    const existing = await client.query<{ id: string; state: string }>(
      `SELECT id, state FROM account_requests WHERE user_id=$1 AND type=$2 AND state IN ('PENDING','APPROVED')`,
      [input.userId, input.type],
    );
    let caseId: string;
    let state: string;
    if (existing.rowCount) {
      caseId = existing.rows[0]!.id;
      state = existing.rows[0]!.state;
    } else {
      const inserted = await client.query<{ id: string; state: string }>(
        `INSERT INTO account_requests (user_id, type, reason, blocking_items)
         VALUES ($1,$2,$3,$4) RETURNING id, state`,
        [input.userId, input.type, input.reason, JSON.stringify(blocking)],
      );
      caseId = inserted.rows[0]!.id;
      state = inserted.rows[0]!.state;
      if (input.type === "DELETE") {
        await client.query(`UPDATE users SET status='DELETION_PENDING', updated_at=now() WHERE id=$1 AND status='ACTIVE'`, [
          input.userId,
        ]);
      }
    }
    await writeAudit(
      { actorId: input.userId, actorType: "USER", action: `ACCOUNT_${input.type}_REQUESTED`, resourceType: "account_request", resourceId: caseId },
      client,
    );
    return { caseId, state, blockingItems: blocking };
  });
}

export function randomCsrf(): string {
  return randomToken(24);
}

export { safeEqualHex, sha256Hex, revokeAllSessions };
