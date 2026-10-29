import type { NextFunction, Request, Response } from "express";
import { AppError } from "../errors.ts";
import { findSessionByToken, verifyCsrf, type SessionRecord } from "../../services/session.ts";
import { readCsrfHeader, readSessionToken } from "./security.ts";
import { query } from "../../db/client.ts";
import type { StaffRole } from "../../../../shared/enums.ts";
import { SESSION_POLICY } from "../../../../shared/protocol.ts";
import { userRoles } from "../../services/account.ts";
import { writeAudit } from "../../services/audit.ts";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: { session: SessionRecord; user: AuthUser };
    }
  }
}

export interface AuthUser {
  id: string;
  nickname: string;
  status: string;
  roles: StaffRole[];
  recentAuth: boolean;
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

async function loadUser(userId: string): Promise<AuthUser | null> {
  const result = await query<{ id: string; nickname: string; status: string }>(
    `SELECT id, nickname, status FROM users WHERE id=$1`,
    [userId],
  );
  const row = result.rows[0];
  if (!row) return null;
  return { id: row.id, nickname: row.nickname, status: row.status, roles: await userRoles(row.id), recentAuth: false };
}

/**
 * 会话中间件：解析 Cookie、校验 CSRF（写方法）、加载用户与角色。
 * 前端在登录响应与 /me 中拿到 csrfToken，写请求放入 x-csrf-token 头。
 */
export function sessionMiddleware() {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      const token = readSessionToken(req);
      if (!token) return next();
      const session = await findSessionByToken(token);
      if (!session) return next();
      const user = await loadUser(session.userId);
      if (!user) return next();
      if (!SAFE_METHODS.has(req.method)) {
        const csrf = readCsrfHeader(req);
        if (!verifyCsrf(session, csrf)) {
          throw new AppError("CSRF_INVALID");
        }
      }
      const recent =
        !!session.recentAuthAt &&
        Date.now() - session.recentAuthAt.getTime() <= SESSION_POLICY.recentAuthSeconds * 1000;
      req.auth = { session, user: { ...user, recentAuth: recent } };
      next();
    } catch (error) {
      next(error);
    }
  };
}

export function requireAuth(req: Request, _res: Response, next: NextFunction): void {
  if (!req.auth) return next(new AppError("AUTH_REQUIRED"));
  if (req.auth.user.status === "ANONYMIZED") return next(new AppError("ACCOUNT_RESTRICTED"));
  next();
}

/** 受限账号可登录、可处理存量订单，但禁止新申请/发布等写业务。 */
export function requireActiveAccount(req: Request, _res: Response, next: NextFunction): void {
  if (!req.auth) return next(new AppError("AUTH_REQUIRED"));
  if (req.auth.user.status === "RESTRICTED") return next(new AppError("ACCOUNT_RESTRICTED"));
  if (req.auth.user.status === "DELETION_PENDING") {
    return next(new AppError("ACCOUNT_RESTRICTED", { message: "注销申请处理中，暂时不能发起新的借用或发布。" }));
  }
  if (req.auth.user.status === "ANONYMIZED") return next(new AppError("ACCOUNT_RESTRICTED"));
  next();
}

export function requireRecentAuth(req: Request, _res: Response, next: NextFunction): void {
  if (!req.auth) return next(new AppError("AUTH_REQUIRED"));
  if (!req.auth.user.recentAuth) {
    return next(new AppError("FORBIDDEN", { message: "此操作需要重新验证手机号。", fieldErrors: { reauth: "需重新验证" } }));
  }
  next();
}

/**
 * 运营权限门槛：角色 + 8 小时内的会话（不含第二因素）。
 * 只用于第二因素自身的入口（enroll/confirm/verify），业务接口一律用 requireStaff。
 */
export function requireStaffRole(roles: StaffRole[]) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      if (!req.auth) throw new AppError("AUTH_REQUIRED");
      const userRolesList = req.auth.user.roles;
      if (!userRolesList.some((role) => roles.includes(role) || role === "SUPER_ADMIN")) {
        await auditAdminDenied(req, roles);
        throw new AppError("FORBIDDEN");
      }
      const createdAt = await query<{ created_at: Date }>(`SELECT created_at FROM sessions WHERE id=$1`, [
        req.auth.session.id,
      ]);
      const created = createdAt.rows[0]?.created_at;
      if (created && Date.now() - new Date(created).getTime() > SESSION_POLICY.staffSeconds * 1000) {
        throw new AppError("STAFF_MFA_REQUIRED", { message: "运营会话已超过 8 小时，请重新登录。" });
      }
      next();
    } catch (error) {
      next(error);
    }
  };
}

/**
 * 运营权限（完整门槛）：角色 + 第二因素已激活 + 8 小时内的会话 + 30 分钟内的 staff assurance。
 * - assurance 由 POST /admin/auth/mfa/verify 建立，过期后重新验证即可，不需退出登录。
 * - 越权访问写审计（AC-011）；MFA 过期属于正常流程，不记为越权。
 */
export function requireStaff(roles: StaffRole[]) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      if (!req.auth) throw new AppError("AUTH_REQUIRED");
      const userRolesList = req.auth.user.roles;
      if (!userRolesList.some((role) => roles.includes(role) || role === "SUPER_ADMIN")) {
        await auditAdminDenied(req, roles);
        throw new AppError("FORBIDDEN");
      }
      const createdAt = await query<{ created_at: Date }>(`SELECT created_at FROM sessions WHERE id=$1`, [
        req.auth.session.id,
      ]);
      const created = createdAt.rows[0]?.created_at;
      if (created && Date.now() - new Date(created).getTime() > SESSION_POLICY.staffSeconds * 1000) {
        throw new AppError("STAFF_MFA_REQUIRED", { message: "运营会话已超过 8 小时，请重新登录。" });
      }
      const mfa = await query<{ verified_at: Date | null }>(
        `SELECT verified_at FROM staff_mfa WHERE user_id=$1`,
        [req.auth.user.id],
      );
      if (!mfa.rows[0]?.verified_at) {
        throw new AppError("STAFF_MFA_REQUIRED", { message: "运营后台需要先完成第二因素绑定与激活。" });
      }
      const assuredAt = req.auth.session.staffAssuranceAt;
      const assured =
        !!assuredAt && Date.now() - new Date(assuredAt).getTime() <= SESSION_POLICY.staffAssuranceSeconds * 1000;
      if (!assured) {
        throw new AppError("STAFF_MFA_REQUIRED", {
          message: "后台操作需要先验证第二因素（验证后 30 分钟内有效）。",
          fieldErrors: { mfa: "verify" },
        });
      }
      next();
    } catch (error) {
      next(error);
    }
  };
}

/** 关键越权尝试（已登录但无相应运营角色）写审计；匿名请求不记，避免噪音。 */
async function auditAdminDenied(req: Request, roles: StaffRole[]): Promise<void> {
  if (!req.auth) return;
  try {
    await writeAudit({
      actorId: req.auth.user.id,
      actorType: req.auth.user.roles.length > 0 ? "STAFF" : "USER",
      action: "ADMIN_ACCESS_DENIED",
      resourceType: "admin_route",
      resourceId: req.path.slice(0, 120),
      reason: `requires:${roles.join(",")}`,
      requestId: req.requestId,
    });
  } catch {
    // 审计失败不能反向阻断拒绝响应。
  }
}

/** 本人回避：员工不能审核自己的礼服/订单资金动作。 */
export function assertNotSelf(staffId: string, resourceOwnerId: string): void {
  if (staffId === resourceOwnerId) {
    throw new AppError("FORBIDDEN", { message: "不能处理与自己相关的记录，请转交其他工作人员。" });
  }
}
