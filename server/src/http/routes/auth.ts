import { Router } from "express";
import { sendData } from "../respond.ts";
import { AppError } from "../errors.ts";
import { otpRequestSchema, otpVerifySchema, reauthenticateSchema } from "../../../../shared/schemas.ts";
import { requestOtp, consumeOtp } from "../../services/otp.ts";
import { loginWithOtp, getUserPublic } from "../../services/account.ts";
import {
  deviceLabelFrom,
  isRecentAuth,
  markRecentAuth,
  revokeSession,
  revokeAllSessions,
  setCsrfToken,
  verifyCsrf,
} from "../../services/session.ts";
import { decryptPhone, hashToken, phoneLookupHmac, randomToken } from "../../crypto/keys.ts";
import { query } from "../../db/client.ts";
import { requireAuth } from "../middleware/auth.ts";
import { clearAuthCookies, setCsrfCookie, setSessionCookie } from "./cookies.ts";
import { readCsrfHeader } from "../middleware/security.ts";
import { rateLimit } from "../middleware/rateLimit.ts";

export const authRouter: Router = Router();

authRouter.post("/auth/otp", async (req, res) => {
  const body = otpRequestSchema.parse(req.body);
  const result = await requestOtp({ phone: body.phone, purpose: "LOGIN", ip: req.ip });
  sendData(res, { ...result, testMode: process.env.APP_ENV !== "production" });
});

/**
 * 登录/注册。成功后设置 HttpOnly 会话 Cookie + 可读 CSRF 双提交 Cookie。
 * 响应体再次返回 csrfToken，供前端立即放入内存，避免读 Cookie 的延迟问题。
 */
authRouter.post(
  "/auth/verify",
  rateLimit({ scope: "otp-verify", limit: 30, windowSeconds: 3600, key: (req) => req.ip ?? null }),
  async (req, res) => {
    const body = otpVerifySchema.parse(req.body);
    const ua = req.get("user-agent");
    const result = await loginWithOtp({
      challengeId: body.challengeId,
      code: body.code,
      adultDeclared: body.adultDeclared,
      agreementVersions: body.agreementVersions,
      nickname: body.nickname,
      deviceLabel: deviceLabelFrom(ua),
      userAgentHash: ua ? hashToken(ua).slice(0, 32) : null,
    });
    setSessionCookie(req, res, result.session.token, result.csrfToken);
    sendData(res, {
      user: result.user,
      created: result.created,
      csrfToken: result.csrfToken,
      expiresAt: result.session.expiresAt.toISOString(),
      absoluteExpiresAt: result.session.absoluteExpiresAt.toISOString(),
    });
  },
);

/**
 * 敏感操作前重新验证手机号（15 分钟窗口）。
 * 挑战必须是 REAUTH 且属于当前用户手机号，不能用于登录或换号。
 */
authRouter.post("/auth/reauthenticate", requireAuth, async (req, res) => {
  const body = reauthenticateSchema.parse(req.body);
  // 写方法已由 sessionMiddleware 校验双提交 CSRF；这里再确认会话中的摘要。
  if (!verifyCsrf(req.auth!.session, readCsrfHeader(req))) throw new AppError("CSRF_INVALID");
  const row = await query<{ phone_ciphertext: string }>(`SELECT phone_ciphertext FROM users WHERE id=$1`, [
    req.auth!.user.id,
  ]);
  if (!row.rowCount) throw new AppError("RESOURCE_NOT_FOUND");
  const lookup = phoneLookupHmac(decryptPhone(row.rows[0]!.phone_ciphertext));
  await consumeOtp({ challengeId: body.challengeId, code: body.code, purpose: "REAUTH", expectedLookup: lookup });
  await markRecentAuth(req.auth!.session.id);
  sendData(res, { recentAuth: true });
});

/** 申请重新验证的挑战（不发送给未登录用户以外的号码）。 */
authRouter.post("/auth/reauthenticate/otp", requireAuth, async (req, res) => {
  const row = await query<{ phone_ciphertext: string }>(`SELECT phone_ciphertext FROM users WHERE id=$1`, [
    req.auth!.user.id,
  ]);
  if (!row.rowCount) throw new AppError("RESOURCE_NOT_FOUND");
  const phone = decryptPhone(row.rows[0]!.phone_ciphertext);
  const result = await requestOtp({ phone, purpose: "REAUTH", ip: req.ip });
  sendData(res, result);
});

authRouter.post("/auth/logout", requireAuth, async (req, res) => {
  await revokeSession(req.auth!.session.id);
  clearAuthCookies(req, res);
  sendData(res, { revoked: true });
});

authRouter.post("/auth/logout-all", requireAuth, async (req, res) => {
  const count = await revokeAllSessions(req.auth!.user.id);
  clearAuthCookies(req, res);
  sendData(res, { revoked: count });
});

/**
 * 显式刷新 CSRF 令牌。GET /me 只读，不轮换令牌，
 * 避免并发页面读取时把正常请求判为过期。
 */
authRouter.post("/auth/csrf", requireAuth, async (req, res) => {
  const csrf = randomToken(24);
  await setCsrfToken(req.auth!.session.id, csrf);
  setCsrfCookie(req, res, csrf);
  sendData(res, { csrfToken: csrf });
});

/** 当前用户、角色与最近验证状态。CSRF 令牌由 /auth/csrf 或登录响应提供。 */
authRouter.get("/me", requireAuth, async (req, res) => {
  const user = await getUserPublic(req.auth!.user.id);
  sendData(res, {
    user,
    recentAuth: isRecentAuth(req.auth!.session),
    sessionExpiresAt: req.auth!.session.expiresAt.toISOString(),
  });
});
