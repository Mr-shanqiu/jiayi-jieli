import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { query, withTransaction } from "../db/client.ts";
import { AppError } from "../http/errors.ts";
import { SESSION_POLICY } from "../../../shared/protocol.ts";
import { STAFF_ROLES, type StaffRole } from "../../../shared/enums.ts";
import { decryptPayload, decryptTotpSecret, encryptPayload, encryptTotpSecret, recoveryCodeDigest } from "../crypto/pii.ts";
import { sha256Hex } from "../crypto/keys.ts";
import { writeAudit } from "./audit.ts";
import { notify } from "./notify.ts";
import { userRoles } from "./account.ts";
import { addHours, addSeconds } from "../util/time.ts";
import { generateRecoveryCodes, generateTotpSecret, otpauthUrl, verifyTotp } from "./totp.ts";

/**
 * 运营工作台内核（T-13）：第二因素、双人复核、用户限制。
 *
 * - MFA：enroll 只发一次性配置；confirm 激活并生成恢复码；verify 才建立“短期 assurance”。
 *   重新绑定必须验证当前验证器，不能直接调用 enroll 覆盖（ENGINEERING 6.2）。
 * - 双人复核：提案只在另一名具备权限的人批准后执行；过期、自批都要明确拒绝。
 * - 用户限制：只影响新业务，不阻断存量履约与退款（AC-014）。
 */

/* ------------------------------ 第二因素 ------------------------------ */

export interface MfaStatus {
  bound: boolean;
  recoveryCodesLeft: number;
  verifiedAt: string | null;
}

export async function getMfaStatus(userId: string): Promise<MfaStatus> {
  const row = await query<{ verified_at: Date | null; recovery_code_hashes: string[] }>(
    `SELECT verified_at, recovery_code_hashes FROM staff_mfa WHERE user_id=$1`,
    [userId],
  );
  const record = row.rows[0];
  if (!record) return { bound: false, recoveryCodesLeft: 0, verifiedAt: null };
  return {
    bound: !!record.verified_at,
    recoveryCodesLeft: (record.recovery_code_hashes ?? []).length,
    verifiedAt: record.verified_at ? new Date(record.verified_at).toISOString() : null,
  };
}

async function lockMfa(client: PoolClient, userId: string) {
  const result = await client.query<{
    user_id: string;
    encrypted_secret: string;
    verified_at: Date | null;
    recovery_code_hashes: string[];
    failed_attempts: number;
  }>(`SELECT * FROM staff_mfa WHERE user_id=$1 FOR UPDATE`, [userId]);
  return result.rows[0] ?? null;
}

function assertAttemptsAllowed(row: { failed_attempts: number }, action: string): void {
  if (row.failed_attempts >= SESSION_POLICY.totpMaxAttempts) {
    throw new AppError("RATE_LIMITED", {
      message: `${action}失败次数过多，请 5 分钟后再试。`,
      retryAfterSeconds: 300,
    });
  }
}

/**
 * 发起绑定：返回一次性 TOTP 配置。已激活的必须提供 resetCode（当前验证器口令）才能换绑。
 */
export async function enrollMfa(input: { userId: string; nickname: string; resetCode?: string; now?: Date }) {
  const now = input.now ?? new Date();
  const result = await withTransaction(async (client) => {
    const existing = await lockMfa(client, input.userId);
    if (existing?.verified_at) {
      if (!input.resetCode) throw new AppError("MFA_BINDING_EXISTS");
      assertAttemptsAllowed(existing, "换绑验证");
      const ok = verifyTotp(decryptTotpSecret(existing.encrypted_secret), input.resetCode, now);
      if (!ok) {
        await client.query(`UPDATE staff_mfa SET failed_attempts=failed_attempts+1, last_failed_at=$2 WHERE user_id=$1`, [
          input.userId,
          now.toISOString(),
        ]);
        throw new AppError("FORBIDDEN", { message: "当前验证器口令不正确，不能换绑。" });
      }
    }
    const secret = generateTotpSecret();
    await client.query(
      `INSERT INTO staff_mfa (user_id, encrypted_secret, verified_at, recovery_code_hashes, failed_attempts, updated_at)
       VALUES ($1,$2,NULL,'[]'::jsonb,0,$3)
       ON CONFLICT (user_id) DO UPDATE SET
         encrypted_secret=$2, verified_at=NULL, recovery_code_hashes='[]'::jsonb,
         failed_attempts=0, last_failed_at=NULL, updated_at=$3`,
      [input.userId, encryptTotpSecret(secret), now.toISOString()],
    );
    await writeAudit(
      {
        actorId: input.userId,
        actorType: "STAFF",
        action: "STAFF_MFA_ENROLLED",
        resourceType: "user",
        resourceId: input.userId,
        reason: existing?.verified_at ? "REBIND" : "FIRST_BIND",
      },
      client,
    );
    return secret;
  });
  return {
    secret: result,
    otpauthUrl: otpauthUrl(result, input.nickname),
    stepSeconds: SESSION_POLICY.totpStepSeconds,
  };
}

/** 激活绑定：校验一次口令后置 verified_at，并一次性发放恢复码（服务端只存摘要）。 */
export async function confirmMfa(input: { userId: string; code: string; now?: Date }) {
  const now = input.now ?? new Date();
  return withTransaction(async (client) => {
    const row = await lockMfa(client, input.userId);
    if (!row) throw new AppError("STAFF_MFA_REQUIRED", { message: "请先发起第二因素绑定。" });
    if (row.verified_at) {
      throw new AppError("MFA_BINDING_EXISTS", { message: "第二因素已激活；如需换绑请先验证当前验证器。" });
    }
    assertAttemptsAllowed(row, "验证");
    const ok = verifyTotp(decryptTotpSecret(row.encrypted_secret), input.code, now);
    if (!ok) {
      await client.query(`UPDATE staff_mfa SET failed_attempts=failed_attempts+1, last_failed_at=$2 WHERE user_id=$1`, [
        input.userId,
        now.toISOString(),
      ]);
      throw new AppError("FORBIDDEN", { message: "验证码不正确，请确认验证器时间后重试。" });
    }
    const recoveryCodes = generateRecoveryCodes();
    await client.query(
      `UPDATE staff_mfa SET verified_at=$2, recovery_code_hashes=$3, failed_attempts=0, last_failed_at=NULL, updated_at=$2
       WHERE user_id=$1`,
      [input.userId, now.toISOString(), JSON.stringify(recoveryCodes.map(recoveryCodeDigest))],
    );
    await writeAudit(
      { actorId: input.userId, actorType: "STAFF", action: "STAFF_MFA_BOUND", resourceType: "user", resourceId: input.userId },
      client,
    );
    return { recoveryCodes };
  });
}

/**
 * 短期 assurance：TOTP 口令或一次性恢复码验证成功后，为当前会话建立一个限时窗口。
 * 返回 method 便于审计区分“口令 / 恢复码”。
 */
export async function verifyMfa(input: { sessionId: string; userId: string; code: string; now?: Date }) {
  const now = input.now ?? new Date();
  const assuredUntil = addSeconds(now, SESSION_POLICY.staffAssuranceSeconds);
  return withTransaction(async (client) => {
    const row = await lockMfa(client, input.userId);
    if (!row?.verified_at) throw new AppError("STAFF_MFA_REQUIRED", { message: "请先完成第二因素绑定与激活。" });
    assertAttemptsAllowed(row, "验证");

    let method: "TOTP" | "RECOVERY" | null = null;
    if (verifyTotp(decryptTotpSecret(row.encrypted_secret), input.code, now)) {
      method = "TOTP";
    } else if (input.code.trim().length > 0) {
      const digest = recoveryCodeDigest(input.code.trim());
      const hashes = row.recovery_code_hashes ?? [];
      if (hashes.includes(digest)) {
        method = "RECOVERY";
        await client.query(`UPDATE staff_mfa SET recovery_code_hashes=$2, failed_attempts=0 WHERE user_id=$1`, [
          input.userId,
          JSON.stringify(hashes.filter((hash) => hash !== digest)),
        ]);
      }
    }
    if (!method) {
      await client.query(`UPDATE staff_mfa SET failed_attempts=failed_attempts+1, last_failed_at=$2 WHERE user_id=$1`, [
        input.userId,
        now.toISOString(),
      ]);
      throw new AppError("FORBIDDEN", { message: "验证码不正确；也可使用一个恢复码（用后作废）。" });
    }
    if (method === "TOTP") {
      await client.query(`UPDATE staff_mfa SET failed_attempts=0, last_failed_at=NULL WHERE user_id=$1`, [input.userId]);
    }
    await client.query(`UPDATE sessions SET staff_assurance_at=$2 WHERE id=$1`, [input.sessionId, now.toISOString()]);
    await writeAudit(
      {
        actorId: input.userId,
        actorType: "STAFF",
        action: "STAFF_MFA_VERIFIED",
        resourceType: "session",
        resourceId: input.sessionId,
        reason: method,
      },
      client,
    );
    return { method, assuredUntil: assuredUntil.toISOString(), assuranceSeconds: SESSION_POLICY.staffAssuranceSeconds };
  });
}

/* ------------------------------ 双人复核 ------------------------------ */

export type PolicyType = "BORROW_RULES" | "USER_AGREEMENT" | "PRIVACY_POLICY" | "PUBLIC_CONFIG" | "OPERATIONS";
export const POLICY_TYPES: readonly PolicyType[] = [
  "BORROW_RULES",
  "USER_AGREEMENT",
  "PRIVACY_POLICY",
  "PUBLIC_CONFIG",
  "OPERATIONS",
] as const;
const CONSENT_DOC_TYPES = new Set(["USER_AGREEMENT", "PRIVACY_POLICY", "BORROW_RULES"]);

export interface ApprovalView {
  id: string;
  actionType: string;
  state: string;
  reason: string;
  requestedBy: { id: string; nickname: string };
  approvedBy: { id: string; nickname: string } | null;
  decisionReason: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
  expiresAt: string;
  executedAt: string | null;
}

async function toApprovalView(row: {
  id: string;
  action_type: string;
  state: string;
  reason: string;
  payload_encrypted: string;
  requested_by: string;
  requester_nickname: string;
  approved_by: string | null;
  approver_nickname: string | null;
  decision_reason: string | null;
  created_at: Date;
  expires_at: Date;
  executed_at: Date | null;
}): Promise<ApprovalView> {
  let payload: Record<string, unknown> = {};
  try {
    payload = JSON.parse(decryptPayload(row.payload_encrypted)) as Record<string, unknown>;
  } catch {
    payload = { unreadable: true };
  }
  return {
    id: row.id,
    actionType: row.action_type,
    state: row.state,
    reason: row.reason,
    requestedBy: { id: row.requested_by, nickname: row.requester_nickname },
    approvedBy: row.approved_by ? { id: row.approved_by, nickname: row.approver_nickname ?? "" } : null,
    decisionReason: row.decision_reason,
    payload,
    createdAt: new Date(row.created_at).toISOString(),
    expiresAt: new Date(row.expires_at).toISOString(),
    executedAt: row.executed_at ? new Date(row.executed_at).toISOString() : null,
  };
}

const APPROVAL_COLUMNS = `
  a.*, ru.nickname AS requester_nickname, au.nickname AS approver_nickname
`;

export async function listApprovals(input: { state?: string; limit?: number } = {}): Promise<ApprovalView[]> {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
  const params: unknown[] = [];
  let where = "";
  if (input.state) {
    params.push(input.state);
    where = `WHERE a.state=$1`;
  }
  params.push(limit);
  const result = await query<any>(
    `SELECT ${APPROVAL_COLUMNS}
     FROM approval_requests a
     JOIN users ru ON ru.id=a.requested_by
     LEFT JOIN users au ON au.id=a.approved_by
     ${where}
     ORDER BY CASE WHEN a.state='PENDING' THEN 0 ELSE 1 END, a.created_at DESC
     LIMIT $${params.length}`,
    params,
  );
  return Promise.all(result.rows.map(toApprovalView));
}

async function lockApproval(client: PoolClient, approvalId: string) {
  const result = await client.query<{
    id: string;
    action_type: string;
    resource_id: string | null;
    payload_encrypted: string;
    reason: string;
    requested_by: string;
    state: string;
    expires_at: Date;
  }>(`SELECT * FROM approval_requests WHERE id=$1 FOR UPDATE`, [approvalId]);
  return result.rows[0] ?? null;
}

async function ensureSecondReviewer(client: PoolClient, approval: { requested_by: string }, actorId: string) {
  if (actorId === approval.requested_by) {
    throw new AppError("FORBIDDEN", { message: "需要另一名复核人批准，提交人不能自我复核。" });
  }
  const roles = await userRoles(actorId);
  if (!roles.includes("SUPER_ADMIN")) {
    throw new AppError("FORBIDDEN", { message: "该复核需要超级管理员权限。" });
  }
}

export async function approveRequest(input: { approvalId: string; actorId: string; now?: Date }) {
  const now = input.now ?? new Date();
  return withTransaction(async (client) => {
    const approval = await lockApproval(client, input.approvalId);
    if (!approval) throw new AppError("RESOURCE_NOT_FOUND");
    if (approval.state !== "PENDING") throw new AppError("APPROVAL_CONFLICT", { message: "该提案已不在待批准状态。" });
    if (new Date(approval.expires_at).getTime() < now.getTime()) {
      await client.query(`UPDATE approval_requests SET state='EXPIRED', updated_at=$2 WHERE id=$1`, [
        approval.id,
        now.toISOString(),
      ]);
      throw new AppError("APPROVAL_CONFLICT", { message: "提案已过期，请重新提交。" });
    }
    await ensureSecondReviewer(client, approval, input.actorId);

    const payload = JSON.parse(decryptPayload(approval.payload_encrypted)) as Record<string, any>;
    if (approval.action_type === "STAFF_ROLE_CHANGE") {
      const { targetUserId, op, role } = payload as { targetUserId: string; op: "grant" | "revoke"; role: StaffRole };
      if (!(STAFF_ROLES as readonly string[]).includes(role)) throw new AppError("VALIDATION_FAILED", { message: "角色不合法。" });
      if (op === "grant") {
        const inserted = await client.query(
          `INSERT INTO staff_roles (user_id, role, granted_by) SELECT $1,$2,$3 WHERE NOT EXISTS (
             SELECT 1 FROM staff_roles WHERE user_id=$1 AND role=$2 AND revoked_at IS NULL
           )`,
          [targetUserId, role, input.actorId],
        );
        if (!inserted.rowCount) throw new AppError("APPROVAL_CONFLICT", { message: "该角色已处于授予状态。" });
        await writeAudit(
          {
            actorId: input.actorId,
            actorType: "STAFF",
            action: "STAFF_ROLE_GRANTED",
            resourceType: "user",
            resourceId: targetUserId,
            reason: `${role}（复核 ${approval.id}）`,
          },
          client,
        );
      } else {
        const revoked = await client.query(
          `UPDATE staff_roles SET revoked_at=$3, revoked_by=$4 WHERE user_id=$1 AND role=$2 AND revoked_at IS NULL`,
          [targetUserId, role, now.toISOString(), input.actorId],
        );
        if (!revoked.rowCount) throw new AppError("APPROVAL_CONFLICT", { message: "该角色当前不是授予状态。" });
        await writeAudit(
          {
            actorId: input.actorId,
            actorType: "STAFF",
            action: "STAFF_ROLE_REVOKED",
            resourceType: "user",
            resourceId: targetUserId,
            reason: `${role}（复核 ${approval.id}）`,
          },
          client,
        );
      }
      await notify(client, {
        userId: targetUserId,
        eventKey: `staff-role-change:${approval.id}`,
        title: op === "grant" ? "运营角色已授予" : "运营角色已调整",
        body:
          op === "grant"
            ? `你的账号已授予 ${role} 角色。后台操作需要先完成第二因素验证。`
            : `你的 ${role} 角色已被解除；如有疑问请联系运营负责人。`,
        targetPath: "/me",
        type: "ACCOUNT",
      });
    } else if (approval.action_type === "POLICY_PUBLISH") {
      const { type, version, config, documentText, effectiveAt } = payload as {
        type: PolicyType;
        version: string;
        config?: Record<string, unknown>;
        documentText?: string;
        effectiveAt?: string;
      };
      const effective = effectiveAt ? new Date(effectiveAt) : now;
      const duplicate = await client.query(`SELECT 1 FROM policy_versions WHERE type=$1 AND version=$2`, [type, version]);
      if (duplicate.rowCount) throw new AppError("APPROVAL_CONFLICT", { message: "该版本已发布，请换版本号。" });
      await client.query(
        `INSERT INTO policy_versions (type, version, config_json, document_text, effective_at, published_by)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [type, version, JSON.stringify(config ?? {}), documentText ?? null, effective.toISOString(), input.actorId],
      );
      if (CONSENT_DOC_TYPES.has(type) && documentText) {
        await client.query(
          `INSERT INTO consent_documents (document_type, version, text_sha256, body, effective_at, published_by)
           VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (document_type, version) DO NOTHING`,
          [type, version, sha256Hex(documentText), documentText, effective.toISOString(), input.actorId],
        );
      }
      await writeAudit(
        {
          actorId: input.actorId,
          actorType: "STAFF",
          action: "POLICY_VERSION_PUBLISHED",
          resourceType: "policy",
          resourceId: approval.id,
          reason: `${type}@${version}`,
        },
        client,
      );
    } else {
      throw new AppError("INTERNAL_ERROR", { message: `未知的复核类型：${approval.action_type}` });
    }

    await client.query(
      `UPDATE approval_requests SET state='EXECUTED', approved_by=$2, executed_at=$3, updated_at=$3, version=version+1 WHERE id=$1`,
      [approval.id, input.actorId, now.toISOString()],
    );
    return { executed: true };
  });
}

export async function rejectRequest(input: { approvalId: string; actorId: string; reason: string; now?: Date }) {
  const now = input.now ?? new Date();
  return withTransaction(async (client) => {
    const approval = await lockApproval(client, input.approvalId);
    if (!approval) throw new AppError("RESOURCE_NOT_FOUND");
    if (approval.state !== "PENDING") throw new AppError("APPROVAL_CONFLICT", { message: "该提案已不在待批准状态。" });
    await ensureSecondReviewer(client, approval, input.actorId);
    await client.query(
      `UPDATE approval_requests SET state='REJECTED', approved_by=$2, decision_reason=$3, executed_at=NULL,
        updated_at=$4, version=version+1 WHERE id=$1`,
      [approval.id, input.actorId, input.reason, now.toISOString()],
    );
    await writeAudit(
      {
        actorId: input.actorId,
        actorType: "STAFF",
        action: "APPROVAL_REJECTED",
        resourceType: "approval",
        resourceId: approval.id,
        reason: input.reason,
      },
      client,
    );
    return { rejected: true };
  });
}

export async function requestRoleChange(input: {
  actorId: string;
  targetUserId: string;
  op: "grant" | "revoke";
  role: StaffRole;
  reason: string;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  if (input.targetUserId === input.actorId) {
    throw new AppError("FORBIDDEN", { message: "不能变更自己的角色，请由其他管理员发起并复核。" });
  }
  return withTransaction(async (client) => {
    const target = await client.query<{ nickname: string }>(`SELECT nickname FROM users WHERE id=$1`, [input.targetUserId]);
    if (!target.rowCount) throw new AppError("RESOURCE_NOT_FOUND");
    if (input.op === "grant") {
      const active = await client.query(
        `SELECT 1 FROM staff_roles WHERE user_id=$1 AND role=$2 AND revoked_at IS NULL`,
        [input.targetUserId, input.role],
      );
      if (active.rowCount) throw new AppError("APPROVAL_CONFLICT", { message: "该角色已处于授予状态。" });
    } else {
      const active = await client.query(
        `SELECT 1 FROM staff_roles WHERE user_id=$1 AND role=$2 AND revoked_at IS NULL`,
        [input.targetUserId, input.role],
      );
      if (!active.rowCount) throw new AppError("APPROVAL_CONFLICT", { message: "该角色当前不是授予状态。" });
    }
    const id = randomUUID();
    await client.query(
      `INSERT INTO approval_requests (id, action_type, resource_id, payload_encrypted, reason, requested_by, expires_at)
       VALUES ($1,'STAFF_ROLE_CHANGE',$2,$3,$4,$5,$6)`,
      [
        id,
        input.targetUserId,
        encryptPayload(JSON.stringify({ targetUserId: input.targetUserId, op: input.op, role: input.role })),
        input.reason,
        input.actorId,
        addHours(now, 48).toISOString(),
      ],
    );
    await writeAudit(
      {
        actorId: input.actorId,
        actorType: "STAFF",
        action: "APPROVAL_REQUESTED",
        resourceType: "approval",
        resourceId: id,
        reason: `STAFF_ROLE_CHANGE:${input.op}:${input.role}`,
      },
      client,
    );
    return { approvalId: id, state: "PENDING" as const };
  });
}

export async function requestPolicyPublish(input: {
  actorId: string;
  type: PolicyType;
  version: string;
  config?: Record<string, unknown>;
  documentText?: string;
  effectiveAt?: string;
  reason: string;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  if (!POLICY_TYPES.includes(input.type)) throw new AppError("VALIDATION_FAILED", { message: "配置类型不合法。" });
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,39}$/.test(input.version)) {
    throw new AppError("VALIDATION_FAILED", { fieldErrors: { version: "版本号只能包含字母、数字、点、下划线与连字符（≤40）。" } });
  }
  if (CONSENT_DOC_TYPES.has(input.type) && !input.documentText) {
    throw new AppError("VALIDATION_FAILED", { fieldErrors: { documentText: "协议类配置必须提供正式文本。" } });
  }
  const duplicate = await query(`SELECT 1 FROM policy_versions WHERE type=$1 AND version=$2`, [input.type, input.version]);
  if (duplicate.rowCount) {
    throw new AppError("VALIDATION_FAILED", { fieldErrors: { version: "该版本号已存在，旧版本保留、不能覆盖。" } });
  }
  return withTransaction(async (client) => {
    const id = randomUUID();
    await client.query(
      `INSERT INTO approval_requests (id, action_type, resource_id, payload_encrypted, reason, requested_by, expires_at)
       VALUES ($1,'POLICY_PUBLISH',NULL,$2,$3,$4,$5)`,
      [
        id,
        encryptPayload(
          JSON.stringify({
            type: input.type,
            version: input.version,
            config: input.config ?? {},
            documentText: input.documentText,
            effectiveAt: input.effectiveAt,
          }),
        ),
        input.reason,
        input.actorId,
        addHours(now, 72).toISOString(),
      ],
    );
    await writeAudit(
      {
        actorId: input.actorId,
        actorType: "STAFF",
        action: "APPROVAL_REQUESTED",
        resourceType: "approval",
        resourceId: id,
        reason: `POLICY_PUBLISH:${input.type}@${input.version}`,
      },
      client,
    );
    return { approvalId: id, state: "PENDING" as const };
  });
}

/* ------------------------------ 用户限制 ------------------------------ */

export interface RestrictionView {
  id: string;
  userId: string;
  nickname: string;
  scope: string;
  reason: string;
  createdBy: string;
  createdAt: string;
  expiresAt: string | null;
}

async function findActiveRestriction(userId: string) {
  const result = await query<{ id: string; expires_at: Date | null }>(
    `SELECT id, expires_at FROM user_restrictions WHERE user_id=$1 AND lifted_at IS NULL ORDER BY created_at DESC LIMIT 1`,
    [userId],
  );
  return result.rows[0] ?? null;
}

/** 限制：只收紧“新业务”；存量履约/退款/申诉由路由层保持不变（AC-014）。 */
export async function restrictUser(input: {
  actorId: string;
  targetUserId: string;
  scope?: "NEW_BUSINESS";
  reason: string;
  expiresAt?: string | null;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  return withTransaction(async (client) => {
    const target = await client.query<{ nickname: string; status: string }>(
      `SELECT nickname, status FROM users WHERE id=$1 FOR UPDATE`,
      [input.targetUserId],
    );
    if (!target.rowCount) throw new AppError("RESOURCE_NOT_FOUND");
    if (input.targetUserId === input.actorId) {
      throw new AppError("FORBIDDEN", { message: "不能限制自己的账号。" });
    }
    // 已有生效中的限制：先按“被替代”解除，保留历史。
    await client.query(
      `UPDATE user_restrictions SET lifted_at=$2, lifted_by=$3, lifted_reason='SUPERSEDED' WHERE user_id=$1 AND lifted_at IS NULL`,
      [input.targetUserId, now.toISOString(), input.actorId],
    );
    const id = randomUUID();
    await client.query(
      `INSERT INTO user_restrictions (id, user_id, scope, reason, created_by, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [id, input.targetUserId, input.scope ?? "NEW_BUSINESS", input.reason, input.actorId, input.expiresAt ?? null],
    );
    // 注销流程中的账号保持原状态，避免覆盖状态机。
    if (target.rows[0]!.status === "ACTIVE" || target.rows[0]!.status === "RESTRICTED") {
      await client.query(`UPDATE users SET status='RESTRICTED', updated_at=$2, version=version+1 WHERE id=$1`, [
        input.targetUserId,
        now.toISOString(),
      ]);
    }
    if (input.expiresAt) {
      await client.query(
        `INSERT INTO scheduled_jobs (job_key, job_type, resource_id, due_at, payload)
         VALUES ($1,'RESTRICTION_EXPIRY',$2,$3,$4) ON CONFLICT (job_key) DO NOTHING`,
        [`restriction-expiry:${id}`, id, input.expiresAt, JSON.stringify({ restrictionId: id })],
      );
    }
    await writeAudit(
      {
        actorId: input.actorId,
        actorType: "STAFF",
        action: "USER_RESTRICTED",
        resourceType: "user",
        resourceId: input.targetUserId,
        reason: input.reason,
      },
      client,
    );
    await notify(client, {
      userId: input.targetUserId,
      eventKey: `user-restricted:${id}`,
      title: "账号功能限制",
      body: "你的账号暂时不能发起新的借用申请或发布礼服。已有订单的履约、退款与申诉不受影响；如有疑问请联系运营。",
      targetPath: "/me",
      type: "ACCOUNT",
    });
    return { restrictionId: id, expiresAt: input.expiresAt ?? null };
  });
}

export async function liftRestriction(input: {
  actorId: string | null;
  targetUserId: string;
  reason: string;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  return withTransaction(async (client) => {
    const active = await client.query<{ id: string }>(
      `SELECT id FROM user_restrictions WHERE user_id=$1 AND lifted_at IS NULL ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
      [input.targetUserId],
    );
    if (!active.rowCount) throw new AppError("APPROVAL_CONFLICT", { message: "该用户当前没有生效中的限制。" });
    const restrictionId = active.rows[0]!.id;
    await client.query(
      `UPDATE user_restrictions SET lifted_at=$2, lifted_by=$3, lifted_reason=$4 WHERE id=$1`,
      [restrictionId, now.toISOString(), input.actorId, input.reason],
    );
    const current = await client.query<{ status: string }>(`SELECT status FROM users WHERE id=$1 FOR UPDATE`, [
      input.targetUserId,
    ]);
    if (current.rows[0]?.status === "RESTRICTED") {
      await client.query(`UPDATE users SET status='ACTIVE', updated_at=$2, version=version+1 WHERE id=$1`, [
        input.targetUserId,
        now.toISOString(),
      ]);
    }
    await client.query(`UPDATE scheduled_jobs SET state='DONE' WHERE job_key=$1 AND state='PENDING'`, [
      `restriction-expiry:${restrictionId}`,
    ]);
    await writeAudit(
      {
        actorId: input.actorId,
        actorType: input.actorId ? "STAFF" : "SYSTEM",
        action: "USER_RESTRICTION_LIFTED",
        resourceType: "user",
        resourceId: input.targetUserId,
        reason: input.reason,
      },
      client,
    );
    return { lifted: true };
  });
}

/** 到期自动解除（由任务轮询器调用；幂等）。 */
export async function runRestrictionExpiry(now: Date = new Date()): Promise<number> {
  const due = await query<{ id: string; user_id: string }>(
    `SELECT id, user_id FROM user_restrictions
     WHERE lifted_at IS NULL AND expires_at IS NOT NULL AND expires_at <= $1
     ORDER BY expires_at`,
    [now.toISOString()],
  );
  let count = 0;
  for (const row of due.rows) {
    await liftRestriction({ actorId: null, targetUserId: row.user_id, reason: "AUTO_EXPIRED", now });
    count += 1;
  }
  return count;
}

/* ------------------------------ 配置版本 ------------------------------ */

export async function listPolicyVersions(input: { type?: string; limit?: number } = {}) {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
  const params: unknown[] = [];
  let where = "";
  if (input.type) {
    params.push(input.type);
    where = `WHERE type=$1`;
  }
  params.push(limit);
  const result = await query<any>(
    `SELECT id, type, version, config_json, document_text, effective_at, published_by, created_at
     FROM policy_versions ${where}
     ORDER BY created_at DESC LIMIT $${params.length}`,
    params,
  );
  return result.rows.map((row) => ({
    id: row.id,
    type: row.type,
    version: row.version,
    config: row.config_json ?? {},
    documentTextPreview:
      typeof row.document_text === "string" && row.document_text.length > 0
        ? `${row.document_text.slice(0, 120)}${row.document_text.length > 120 ? "…" : ""}`
        : null,
    hasDocumentText: typeof row.document_text === "string" && row.document_text.length > 0,
    effectiveAt: new Date(row.effective_at).toISOString(),
    publishedBy: row.published_by,
    createdAt: new Date(row.created_at).toISOString(),
  }));
}
