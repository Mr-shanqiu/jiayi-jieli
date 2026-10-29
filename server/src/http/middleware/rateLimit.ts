import type { NextFunction, Request, Response } from "express";
import { AppError } from "../errors.ts";
import { pruneOldRateLimits } from "../../db/rateLimit.ts";

/**
 * 频控：数据库存储 + 固定窗口。
 * 多进程/重启后仍有效，不依赖单进程内存（AC-006）。
 */
export function rateLimit(options: {
  scope: string;
  limit: number;
  windowSeconds: number;
  key: (req: Request) => string | null;
}) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      const identity = options.key(req);
      if (!identity) return next();
      const wait = await pruneOldRateLimits(`${options.scope}:${identity}`, options.limit, options.windowSeconds);
      if (wait > 0) {
        throw new AppError("RATE_LIMITED", { retryAfterSeconds: Math.ceil(wait) });
      }
      next();
    } catch (error) {
      next(error);
    }
  };
}
