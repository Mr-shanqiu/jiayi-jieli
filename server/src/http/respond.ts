import type { NextFunction, Request, Response } from "express";
import { ZodError } from "zod";
import { AppError, newRequestId } from "./errors.ts";
import { nowIso } from "../util/time.ts";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      requestId: string;
    }
  }
}

export function requestContext(req: Request, res: Response, next: NextFunction): void {
  req.requestId = newRequestId();
  res.setHeader("x-request-id", req.requestId);
  res.setHeader("cache-control", "no-store");
  next();
}

export function sendData<T>(res: Response, data: T, status = 200): void {
  res.status(status).json({
    data,
    meta: { requestId: res.req.requestId, serverTime: nowIso() },
  });
}

export function errorHandler(error: unknown, req: Request, res: Response, _next: NextFunction): void {
  const requestId = req.requestId ?? newRequestId();
  if (error instanceof AppError) {
    res.status(error.status).json({
      error: {
        code: error.code,
        message: error.message,
        fieldErrors: error.fieldErrors,
        retryable: error.retryable,
        retryAfterSeconds: error.retryAfterSeconds,
      },
      meta: { requestId, serverTime: nowIso() },
    });
    return;
  }
  if (error instanceof ZodError) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of error.issues) {
      const key = issue.path.map(String).join(".") || "_";
      if (!fieldErrors[key]) fieldErrors[key] = issue.message;
    }
    res.status(422).json({
      error: {
        code: "VALIDATION_FAILED",
        message: "提交的信息有误，请检查后再试。",
        fieldErrors,
        retryable: false,
      },
      meta: { requestId, serverTime: nowIso() },
    });
    return;
  }
  // 未预期错误：记录服务端日志（脱敏），对外只给通用信息。
  console.error(`[${requestId}] 未处理异常`, error instanceof Error ? error.stack : error);
  res.status(500).json({
    error: {
      code: "INTERNAL_ERROR",
      message: "服务出现异常，请稍后再试。",
      retryable: true,
    },
    meta: { requestId, serverTime: nowIso() },
  });
}
