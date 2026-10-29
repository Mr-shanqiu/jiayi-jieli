import type { Request } from "express";
import { getConfig } from "../../config.ts";
import { SESSION_COOKIE, CSRF_COOKIE } from "../../../../shared/protocol.ts";

/**
 * Cookie 策略：
 * - 会话令牌 HttpOnly，脚本不可读。
 * - CSRF 使用双提交 Cookie：可读 Cookie + 请求头必须一致，服务端再比对会话中的摘要。
 * 生产必须 Secure；开发允许 http://localhost。
 */
export function cookieOptions(req: Request, maxAgeMs?: number) {
  const config = getConfig();
  return {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: "lax" as const,
    path: "/",
    ...(maxAgeMs ? { maxAge: maxAgeMs } : {}),
  };
}

export function csrfCookieOptions(req: Request) {
  const config = getConfig();
  return {
    httpOnly: false,
    secure: config.cookieSecure,
    sameSite: "lax" as const,
    path: "/",
  };
}

export function clearCookieOptions(req: Request) {
  const config = getConfig();
  return { httpOnly: true, secure: config.cookieSecure, sameSite: "lax" as const, path: "/" };
}

export function setSessionCookie(
  req: Request,
  res: import("express").Response,
  token: string,
  csrfToken: string,
): void {
  res.cookie(SESSION_COOKIE, token, cookieOptions(req));
  res.cookie(CSRF_COOKIE, csrfToken, csrfCookieOptions(req));
}

export function setCsrfCookie(req: Request, res: import("express").Response, csrfToken: string): void {
  res.cookie(CSRF_COOKIE, csrfToken, csrfCookieOptions(req));
}

export function clearAuthCookies(req: Request, res: import("express").Response): void {
  res.clearCookie(SESSION_COOKIE, clearCookieOptions(req));
  res.clearCookie(CSRF_COOKIE, { ...clearCookieOptions(req), httpOnly: false });
}
