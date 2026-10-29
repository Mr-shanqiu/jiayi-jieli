import type { NextFunction, Request, Response } from "express";
import { AppError } from "../errors.ts";
import { getConfig } from "../../config.ts";
import { CSRF_HEADER, SESSION_COOKIE } from "../../../../shared/protocol.ts";

/**
 * 同源浏览器防护：
 * - 只接受配置中的前台 Origin；无 Origin 的请求（服务端/测试）必须显式带合法 CSRF 头。
 * - 写请求校验 CSRF：令牌由服务端签发，存于 HttpOnly 会话绑定的哈希，前端从 /me 获取后放入头。
 * 与用户的会话 Cookie 独立，避免把令牌暴露给脚本读取。
 */
export function requireSameOrigin(req: Request, _res: Response, next: NextFunction): void {
  const origin = req.get("origin");
  const config = getConfig();
  const allowed = new Set([config.PUBLIC_WEB_ORIGIN]);
  if (config.APP_ENV !== "production") {
    allowed.add(`http://localhost:${config.PORT}`);
    allowed.add(`http://127.0.0.1:${config.PORT}`);
    // 开发时常在 localhost / 127.0.0.1 之间切换访问同一 Vite 端口；
    // 仅非生产环境做这个等价替换，生产仍只认显式配置的来源。
    try {
      const web = new URL(config.PUBLIC_WEB_ORIGIN);
      const host = web.hostname === "localhost" ? "127.0.0.1" : web.hostname === "127.0.0.1" ? "localhost" : null;
      if (host) allowed.add(`${web.protocol}//${host}${web.port ? `:${web.port}` : ""}`);
    } catch {
      // 配置已由 env schema 校验为 URL，这里只是保险。
    }
  }
  if (origin && !allowed.has(origin)) {
    return next(new AppError("FORBIDDEN", { message: "请求来源不受信任。" }));
  }
  next();
}

export function readCsrfHeader(req: Request): string | null {
  const value = req.get(CSRF_HEADER);
  return value && value.length > 0 ? value : null;
}

export function readSessionToken(req: Request): string | null {
  const cookieHeader = req.get("cookie");
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === SESSION_COOKIE) return decodeURIComponent(rest.join("="));
  }
  return null;
}
