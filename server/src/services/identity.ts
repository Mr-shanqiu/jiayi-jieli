import { z } from "zod";
import { query, withTransaction } from "../db/client.ts";
import { AppError } from "../http/errors.ts";
import { encryptIdentity, decryptIdentity, identityDigest } from "../crypto/pii.ts";
import { writeAudit } from "./audit.ts";

/**
 * 出借人实名登记。
 *
 * 设计约束（PRD D-15）：
 * - 只做「登记 + 人工核验」，不宣称已接入官方实名接口，也不对外输出证件号。
 * - 姓名与证件号 AES-256-GCM 加密；证件号另存 HMAC 摘要，保证同一证件不能被两个账号登记。
 * - 任何返回给前端/写进审计的内容都只有状态与脱敏信息，没有明文。
 */

export type IdentityState = "NONE" | "PENDING" | "VERIFIED" | "REJECTED";

export interface IdentityView {
  state: IdentityState;
  /** 仅本人可见，例如「张*」「3301**********1234」。 */
  nameMasked: string | null;
  idNumberMasked: string | null;
  reviewReason: string | null;
  submittedAt: string | null;
  reviewedAt: string | null;
  version: number | null;
}

export const identitySubmitSchema = z
  .object({
    legalName: z.string().trim().min(2, "请填写真实姓名").max(30),
    idNumber: z
      .string()
      .trim()
      .regex(/^\d{17}[\dXx]$/, "请填写 18 位居民身份证号"),
  })
  .strict();

export const identityReviewSchema = z
  .object({
    decision: z.enum(["APPROVE", "REJECT"]),
    reason: z.string().trim().max(200).optional(),
  })
  .strict();

type IdentityRow = {
  user_id: string;
  legal_name_ciphertext: string;
  id_number_ciphertext: string;
  id_number_digest: string;
  state: Exclude<IdentityState, "NONE">;
  review_reason: string | null;
  reviewed_at: Date | null;
  submitted_at: Date;
  version: string | number;
};

function maskName(name: string): string {
  const first = name.slice(0, 1);
  return `${first}${"*".repeat(Math.max(1, name.length - 1))}`;
}

function maskIdNumber(idNumber: string): string {
  return `${idNumber.slice(0, 4)}${"*".repeat(10)}${idNumber.slice(-4)}`;
}

function toView(row: IdentityRow | undefined): IdentityView {
  if (!row) {
    return { state: "NONE", nameMasked: null, idNumberMasked: null, reviewReason: null, submittedAt: null, reviewedAt: null, version: null };
  }
  return {
    state: row.state,
    nameMasked: maskName(decryptIdentity(row.legal_name_ciphertext)),
    idNumberMasked: maskIdNumber(decryptIdentity(row.id_number_ciphertext)),
    reviewReason: row.review_reason,
    submittedAt: new Date(row.submitted_at).toISOString(),
    reviewedAt: row.reviewed_at ? new Date(row.reviewed_at).toISOString() : null,
    version: Number(row.version),
  };
}

export async function getIdentity(userId: string): Promise<IdentityView> {
  const result = await query<IdentityRow>(`SELECT * FROM lender_identities WHERE user_id=$1`, [userId]);
  return toView(result.rows[0]);
}

/** 出借前的硬性条件：必须已通过实名登记。 */
export async function assertLenderVerified(userId: string): Promise<void> {
  const result = await query<{ state: string }>(`SELECT state FROM lender_identities WHERE user_id=$1`, [userId]);
  const state = result.rows[0]?.state;
  if (state === "VERIFIED") return;
  throw new AppError("IDENTITY_REQUIRED", {
    message:
      state === "PENDING"
        ? "实名信息正在核验中，通过后才能发布礼服。"
        : state === "REJECTED"
          ? "实名登记未通过，请修改后重新提交。"
          : "发布礼服前需要先完成实名登记。",
  });
}

/**
 * 提交/更新实名信息。已通过的记录不允许再改（改证件号等于换人，需要人工介入），
 * 被驳回的可以重填，待审的可以覆盖（以最新一次为准）。
 */
export async function submitIdentity(input: {
  userId: string;
  legalName: string;
  idNumber: string;
  requestId?: string;
}): Promise<IdentityView> {
  const normalized = input.idNumber.trim().toUpperCase();
  const digest = identityDigest(normalized);
  return withTransaction(async (client) => {
    const existing = await client.query<IdentityRow>(`SELECT * FROM lender_identities WHERE user_id=$1 FOR UPDATE`, [
      input.userId,
    ]);
    const current = existing.rows[0];
    if (current?.state === "VERIFIED") {
      throw new AppError("IDENTITY_LOCKED", { message: "实名信息已通过核验，如需变更请联系客服。" });
    }
    // 同一证件号不能登记到第二个账号。
    const taken = await client.query<{ user_id: string }>(
      `SELECT user_id FROM lender_identities WHERE id_number_digest=$1 AND user_id<>$2`,
      [digest, input.userId],
    );
    if (taken.rowCount) {
      throw new AppError("IDENTITY_CONFLICT", { message: "该证件号已登记在其他账号，请联系客服处理。" });
    }

    const saved = await client.query<IdentityRow>(
      `INSERT INTO lender_identities (user_id, legal_name_ciphertext, id_number_ciphertext, id_number_digest, state)
       VALUES ($1,$2,$3,$4,'PENDING')
       ON CONFLICT (user_id) DO UPDATE SET
         legal_name_ciphertext = EXCLUDED.legal_name_ciphertext,
         id_number_ciphertext = EXCLUDED.id_number_ciphertext,
         id_number_digest = EXCLUDED.id_number_digest,
         state = 'PENDING',
         review_reason = NULL,
         reviewed_by = NULL,
         reviewed_at = NULL,
         version = lender_identities.version + 1,
         submitted_at = now(),
         updated_at = now()
       RETURNING *`,
      [input.userId, encryptIdentity(input.legalName.trim()), encryptIdentity(normalized), digest],
    );
    await writeAudit(
      {
        actorId: input.userId,
        actorType: "USER",
        action: "LENDER_IDENTITY_SUBMITTED",
        resourceType: "lender_identity",
        resourceId: input.userId,
        requestId: input.requestId,
      },
      client,
    );
    return toView(saved.rows[0]);
  });
}

/** 运营核验：只有待审记录可以裁决；驳回必须给原因。 */
export async function reviewIdentity(input: {
  userId: string;
  reviewerId: string;
  decision: "APPROVE" | "REJECT";
  reason?: string;
  requestId?: string;
}): Promise<IdentityView> {
  return withTransaction(async (client) => {
    const row = await client.query<IdentityRow>(`SELECT * FROM lender_identities WHERE user_id=$1 FOR UPDATE`, [
      input.userId,
    ]);
    const current = row.rows[0];
    if (!current) throw new AppError("RESOURCE_NOT_FOUND");
    if (current.state !== "PENDING") throw new AppError("ORDER_STATE_CONFLICT", { message: "该记录不在待审状态。" });
    if (input.decision === "REJECT" && (!input.reason || input.reason.trim().length < 2)) {
      throw new AppError("VALIDATION_FAILED", { fieldErrors: { reason: "驳回需要填写原因。" } });
    }
    const nextState = input.decision === "APPROVE" ? "VERIFIED" : "REJECTED";
    const updated = await client.query<IdentityRow>(
      `UPDATE lender_identities SET state=$2, review_reason=$3, reviewed_by=$4, reviewed_at=now(),
         version=version+1, updated_at=now() WHERE user_id=$1 RETURNING *`,
      [input.userId, nextState, input.reason?.trim() || null, input.reviewerId],
    );
    await writeAudit(
      {
        actorId: input.reviewerId,
        actorType: "STAFF",
        action: input.decision === "APPROVE" ? "LENDER_IDENTITY_VERIFIED" : "LENDER_IDENTITY_REJECTED",
        resourceType: "lender_identity",
        resourceId: input.userId,
        reason: input.reason,
        requestId: input.requestId,
      },
      client,
    );
    return toView(updated.rows[0]);
  });
}

export async function listPendingIdentities() {
  const result = await query<IdentityRow & { nickname: string }>(
    `SELECT li.*, u.nickname FROM lender_identities li
       JOIN users u ON u.id = li.user_id
      WHERE li.state='PENDING'
      ORDER BY li.submitted_at ASC`,
  );
  return result.rows.map((row) => ({ userId: row.user_id, nickname: row.nickname, ...toView(row) }));
}
