import { Router } from "express";
import { z } from "zod";
import { sendData } from "../respond.ts";
import { AppError } from "../errors.ts";
import { requireAuth, requireRecentAuth } from "../middleware/auth.ts";
import {
  accountRequestSchema,
  addressInputSchema,
  addressPatchSchema,
  paginationSchema,
  phoneChangeSchema,
  profilePatchSchema,
} from "../../../../shared/schemas.ts";
import { createAccountRequest, changePhone, getUserPublic } from "../../services/account.ts";
import { listAddresses, createAddress, updateAddress, deleteAddress } from "../../services/address.ts";
import { getIdentity, identitySubmitSchema, submitIdentity } from "../../services/identity.ts";
import { listSessions, revokeAllSessions, revokeSession } from "../../services/session.ts";
import { query, withTransaction } from "../../db/client.ts";
import { requestOtp } from "../../services/otp.ts";
import { decryptPhone, phoneLookupHmac } from "../../crypto/keys.ts";
import { writeAudit } from "../../services/audit.ts";
import { phoneSchema } from "../../../../shared/schemas.ts";

export const meRouter: Router = Router();

meRouter.get("/me/profile", requireAuth, async (req, res) => {
  sendData(res, await getUserPublic(req.auth!.user.id));
});

meRouter.patch("/me", requireAuth, async (req, res) => {
  const body = profilePatchSchema.parse(req.body);
  const userId = req.auth!.user.id;
  return withTransaction(async (client) => {
    const current = await client.query<{ version: string; nickname: string; city_code: string | null }>(
      `SELECT version, nickname, city_code FROM users WHERE id=$1 FOR UPDATE`,
      [userId],
    );
    const row = current.rows[0];
    if (!row) throw new AppError("RESOURCE_NOT_FOUND");
    if (Number(row.version) !== body.expectedVersion) throw new AppError("VERSION_CONFLICT");
    await client.query(
      `UPDATE users SET nickname=COALESCE($2,nickname), city_code=$3, version=version+1, updated_at=now()
       WHERE id=$1 AND version=$4`,
      [userId, body.nickname ?? null, body.cityCode === undefined ? row.city_code : body.cityCode, body.expectedVersion],
    );
    await writeAudit(
      { actorId: userId, actorType: "USER", action: "PROFILE_UPDATED", resourceType: "user", resourceId: userId, requestId: req.requestId },
      client,
    );
    const user = await getUserPublic(userId);
    sendData(res, user);
    return undefined;
  });
});

/* -------------------------------- 会话安全 -------------------------------- */

meRouter.get("/me/sessions", requireAuth, async (req, res) => {
  const rows = await listSessions(req.auth!.user.id, req.auth!.session.id);
  sendData(res, {
    items: rows.map((row) => ({
      id: row.id,
      deviceLabel: row.device_label ?? "未知设备",
      current: row.current,
      lastSeenAt: new Date(row.last_seen_at).toISOString(),
      createdAt: new Date(row.created_at).toISOString(),
      expiresAt: new Date(row.expires_at).toISOString(),
    })),
  });
});

meRouter.post("/me/sessions/:id/revoke", requireAuth, async (req, res) => {
  const target = await query<{ user_id: string }>(`SELECT user_id FROM sessions WHERE id=$1`, [String(req.params.id)]);
  const row = target.rows[0];
  if (!row || row.user_id !== req.auth!.user.id) throw new AppError("RESOURCE_NOT_FOUND");
  await revokeSession(String(req.params.id));
  sendData(res, { revoked: true });
});

meRouter.post("/me/sessions/revoke-others", requireAuth, requireRecentAuth, async (req, res) => {
  const count = await query(
    `UPDATE sessions SET revoked_at=now() WHERE user_id=$1 AND id<>$2 AND revoked_at IS NULL`,
    [req.auth!.user.id, req.auth!.session.id],
  );
  await writeAudit({
    actorId: req.auth!.user.id,
    actorType: "USER",
    action: "SESSIONS_REVOKED_OTHERS",
    resourceType: "session",
    requestId: req.requestId,
  });
  sendData(res, { revoked: count.rowCount ?? 0 });
});

/* -------------------------------- 换手机号 -------------------------------- */

meRouter.post("/me/phone-change/otp", requireAuth, requireRecentAuth, async (req, res) => {
  const body = z.object({ target: z.enum(["OLD", "NEW"]), phone: z.string().optional() }).strict().parse(req.body);
  if (body.target === "OLD") {
    const row = await query<{ phone_ciphertext: string }>(`SELECT phone_ciphertext FROM users WHERE id=$1`, [
      req.auth!.user.id,
    ]);
    if (!row.rowCount) throw new AppError("RESOURCE_NOT_FOUND");
    const phone = decryptPhone(row.rows[0]!.phone_ciphertext);
    const result = await requestOtp({ phone, purpose: "CHANGE_PHONE_OLD", ip: req.ip });
    sendData(res, result);
    return;
  }
  const { phoneSchema: parsePhone } = await import("../../../../shared/schemas.ts");
  const phone = parsePhone.parse(body.phone);
  const exists = await query(`SELECT 1 FROM users WHERE phone_lookup_hmac=$1`, [phoneLookupHmac(phone)]);
  if (exists.rowCount) {
    throw new AppError("VALIDATION_FAILED", { fieldErrors: { phone: "该号码暂时无法使用。" } });
  }
  const result = await requestOtp({ phone, purpose: "CHANGE_PHONE_NEW", ip: req.ip });
  sendData(res, result);
});

meRouter.post("/me/phone-change", requireAuth, requireRecentAuth, async (req, res) => {
  const body = phoneChangeSchema.parse(req.body);
  await changePhone({
    userId: req.auth!.user.id,
    oldChallengeId: body.oldChallengeId,
    oldCode: body.oldCode,
    newChallengeId: body.newChallengeId,
    newCode: body.newCode,
    currentSessionId: req.auth!.session.id,
  });
  sendData(res, { changed: true });
});

/* -------------------------------- 地址 -------------------------------- */

/* ------------------------ 出借人实名登记（T-05 前置） ------------------------ */

meRouter.get("/me/identity", requireAuth, async (req, res) => {
  sendData(res, await getIdentity(req.auth!.user.id));
});

meRouter.post("/me/identity", requireAuth, async (req, res) => {
  const body = identitySubmitSchema.parse(req.body);
  const result = await submitIdentity({
    userId: req.auth!.user.id,
    legalName: body.legalName,
    idNumber: body.idNumber,
    requestId: req.requestId,
  });
  sendData(res, result, 201);
});

meRouter.get("/me/addresses", requireAuth, async (req, res) => {
  sendData(res, { items: await listAddresses(req.auth!.user.id) });
});

meRouter.post("/me/addresses", requireAuth, async (req, res) => {
  const address = await createAddress(req.auth!.user.id, addressInputSchema.parse(req.body), req.requestId);
  sendData(res, address, 201);
});

meRouter.patch("/me/addresses/:id", requireAuth, async (req, res) => {
  const address = await updateAddress(
    req.auth!.user.id,
    String(req.params.id),
    addressPatchSchema.parse(req.body),
    req.requestId,
  );
  sendData(res, address);
});

meRouter.delete("/me/addresses/:id", requireAuth, async (req, res) => {
  await deleteAddress(req.auth!.user.id, String(req.params.id), req.requestId);
  sendData(res, { deleted: true });
});

/* -------------------------------- 通知 -------------------------------- */

meRouter.get("/me/notifications", requireAuth, async (req, res) => {
  const queryParams = paginationSchema.parse(req.query);
  const limit = queryParams.limit ?? 20;
  const cursor = queryParams.cursor ? decodeCursor(queryParams.cursor) : null;
  const unreadOnly = req.query.unread === "true";
  const rows = await query<{
    id: string;
    type: string;
    title: string;
    safe_body: string;
    target_path: string | null;
    read_at: Date | null;
    created_at: Date;
  }>(
    `SELECT id, type, title, safe_body, target_path, read_at, created_at
     FROM notifications
     WHERE user_id=$1
       AND ($2::boolean = false OR read_at IS NULL)
       AND ($3::timestamptz IS NULL OR created_at < $3)
     ORDER BY created_at DESC, id DESC
     LIMIT $4`,
    [req.auth!.user.id, unreadOnly, cursor, limit + 1],
  );
  const items = rows.rows.slice(0, limit).map((row) => ({
    id: row.id,
    type: row.type,
    title: row.title,
    body: row.safe_body,
    targetPath: row.target_path,
    readAt: row.read_at ? new Date(row.read_at).toISOString() : null,
    createdAt: new Date(row.created_at).toISOString(),
  }));
  const nextCursor =
    rows.rows.length > limit ? encodeCursor(new Date(rows.rows[limit - 1]!.created_at).toISOString()) : null;
  const unread = await query<{ count: string }>(
    `SELECT count(*) FROM notifications WHERE user_id=$1 AND read_at IS NULL`,
    [req.auth!.user.id],
  );
  sendData(res, { items, nextCursor, unreadCount: Number(unread.rows[0]?.count ?? 0) });
});

meRouter.post("/me/notifications/:id/read", requireAuth, async (req, res) => {
  const result = await query(
    `UPDATE notifications SET read_at=COALESCE(read_at, now()) WHERE id=$1 AND user_id=$2 RETURNING id, read_at`,
    [String(req.params.id), req.auth!.user.id],
  );
  if (!result.rowCount) throw new AppError("RESOURCE_NOT_FOUND");
  sendData(res, { readAt: new Date(result.rows[0]!.read_at).toISOString() });
});

meRouter.post("/me/notifications/read-all", requireAuth, async (req, res) => {
  const before = z.string().datetime().parse(req.body?.before ?? new Date().toISOString());
  const result = await query(
    `UPDATE notifications SET read_at=now()
     WHERE user_id=$1 AND read_at IS NULL AND created_at <= $2`,
    [req.auth!.user.id, before],
  );
  sendData(res, { marked: result.rowCount ?? 0 });
});

/* -------------------------------- 账号请求 -------------------------------- */

meRouter.post("/me/account-requests", requireAuth, async (req, res) => {
  const body = accountRequestSchema.parse(req.body);
  const result = await createAccountRequest({ userId: req.auth!.user.id, type: body.type, reason: body.reason });
  sendData(res, result, 201);
});

meRouter.get("/me/account-requests", requireAuth, async (req, res) => {
  const rows = await query(
    `SELECT id, type, state, reason, blocking_items, created_at FROM account_requests
     WHERE user_id=$1 ORDER BY created_at DESC LIMIT 20`,
    [req.auth!.user.id],
  );
  sendData(res, {
    items: rows.rows.map((row) => ({
      id: row.id,
      type: row.type,
      state: row.state,
      reason: row.reason,
      blockingItems: row.blocking_items,
      createdAt: new Date(row.created_at).toISOString(),
    })),
  });
});

function encodeCursor(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

function decodeCursor(value: string): string {
  try {
    const decoded = Buffer.from(value, "base64url").toString("utf8");
    return new Date(decoded).toISOString();
  } catch {
    throw new AppError("VALIDATION_FAILED", { fieldErrors: { cursor: "分页标识无效" } });
  }
}
