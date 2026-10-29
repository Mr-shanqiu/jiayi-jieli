import { randomUUID } from "node:crypto";
import { ERROR_HTTP_STATUS, ERROR_MESSAGES, type ErrorCode } from "../../../shared/protocol.ts";

/**
 * 统一业务错误。控制器只抛出 AppError，由错误中间件映射为协议响应；
 * 不把 SQL、堆栈或第三方原始错误返回给客户端。
 */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly retryable: boolean;
  readonly fieldErrors?: Record<string, string>;
  readonly retryAfterSeconds?: number;

  constructor(
    code: ErrorCode,
    options: {
      message?: string;
      fieldErrors?: Record<string, string>;
      retryable?: boolean;
      retryAfterSeconds?: number;
      status?: number;
    } = {},
  ) {
    super(options.message ?? ERROR_MESSAGES[code]);
    this.name = "AppError";
    this.code = code;
    this.status = options.status ?? ERROR_HTTP_STATUS[code];
    this.retryable = options.retryable ?? false;
    this.fieldErrors = options.fieldErrors;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

export class HttpError extends AppError {}

export function newRequestId(): string {
  return `req_${randomUUID()}`;
}
