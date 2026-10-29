/**
 * 协议常量：响应封装、错误码、HTTP 映射与业务默认配置。
 * 前端与服务端读同一份定义，避免各页面出现不同数字。
 */

export const API_PREFIX = "/api/v1";

/** 业务时区：所有日期/截止时间按此解释。 */
export const TIMEZONE = "Asia/Shanghai" as const;

export const ERROR_HTTP_STATUS = {
  VALIDATION_FAILED: 422,
  AUTH_REQUIRED: 401,
  SESSION_EXPIRED: 401,
  FORBIDDEN: 403,
  STAFF_MFA_REQUIRED: 403,
  RESOURCE_NOT_FOUND: 404,
  RATE_LIMITED: 429,
  VERSION_CONFLICT: 409,
  AVAILABILITY_CONFLICT: 409,
  POLICY_CHANGED: 409,
  REVISION_CHANGED: 409,
  ORDER_STATE_CONFLICT: 409,
  HOLD_EXPIRED: 409,
  IDEMPOTENCY_KEY_REUSED: 409,
  SELF_BORROW_NOT_ALLOWED: 403,
  ACCOUNT_RESTRICTED: 403,
  ADULT_DECLARATION_REQUIRED: 422,
  AGREEMENT_CONSENT_REQUIRED: 422,
  ASSET_NOT_READY: 422,
  IDENTITY_REQUIRED: 403,
  IDENTITY_LOCKED: 409,
  IDENTITY_CONFLICT: 409,
  ASSET_NOT_OWNED: 404,
  FUNDS_INSUFFICIENT: 409,
  DISPUTE_AMOUNT_INVALID: 422,
  PROVIDER_UNAVAILABLE: 503,
  PAYMENT_UNVERIFIED: 409,
  RECEIPT_VERIFICATION_REQUIRED: 409,
  PRODUCTION_GATE_CLOSED: 503,
  CSRF_INVALID: 403,
  OPERATIONS_PAUSED: 409,
  MFA_BINDING_EXISTS: 409,
  APPROVAL_CONFLICT: 409,
  INTERNAL_ERROR: 500,
} as const;

export type ErrorCode = keyof typeof ERROR_HTTP_STATUS;

export const ERROR_MESSAGES: Record<ErrorCode, string> = {
  VALIDATION_FAILED: "提交的信息有误，请检查后再试。",
  AUTH_REQUIRED: "请先登录。",
  SESSION_EXPIRED: "登录已过期，请重新登录。",
  FORBIDDEN: "没有执行此操作的权限。",
  STAFF_MFA_REQUIRED: "需要完成第二因素验证。",
  IDENTITY_REQUIRED: "发布礼服前需要先完成实名登记。",
  IDENTITY_LOCKED: "实名信息已通过核验，如需变更请联系客服。",
  IDENTITY_CONFLICT: "该证件号已登记在其他账号。",
  RESOURCE_NOT_FOUND: "未找到对应内容。",
  RATE_LIMITED: "操作过于频繁，请稍后再试。",
  VERSION_CONFLICT: "数据已发生变化，请刷新后重试。",
  AVAILABILITY_CONFLICT: "所选档期已被占用，请重新选择。",
  POLICY_CHANGED: "相关规则已更新，请重新确认。",
  REVISION_CHANGED: "礼服信息已更新，请重新查看。",
  ORDER_STATE_CONFLICT: "当前状态不允许此操作。",
  HOLD_EXPIRED: "档期保留已结束，正在确认支付结果。",
  IDEMPOTENCY_KEY_REUSED: "同一请求标识已用于不同内容。",
  SELF_BORROW_NOT_ALLOWED: "不能借用自己发布的礼服。",
  ACCOUNT_RESTRICTED: "账号当前受限。",
  ADULT_DECLARATION_REQUIRED: "需要确认已年满 18 周岁。",
  AGREEMENT_CONSENT_REQUIRED: "需要同意用户协议与隐私政策。",
  ASSET_NOT_READY: "图片仍在处理中，请稍后再试。",
  ASSET_NOT_OWNED: "未找到对应文件。",
  FUNDS_INSUFFICIENT: "可用资金不足。",
  DISPUTE_AMOUNT_INVALID: "争议金额不合法。",
  PROVIDER_UNAVAILABLE: "外部服务暂不可用，请稍后查询结果。",
  PAYMENT_UNVERIFIED: "支付结果尚待服务端确认。",
  RECEIPT_VERIFICATION_REQUIRED: "需要先完成核验。",
  PRODUCTION_GATE_CLOSED: "服务尚未正式开放，请稍后再试。",
  CSRF_INVALID: "页面已过期，请刷新后重试。",
  OPERATIONS_PAUSED: "平台暂停受理新的借用申请，请稍后再试。",
  MFA_BINDING_EXISTS: "已绑定第二因素，如需更换请先验证当前验证器。",
  APPROVAL_CONFLICT: "复核状态已变化，请刷新后重试。",
  INTERNAL_ERROR: "服务出现异常，请稍后再试。",
};

/**
 * 业务默认值，全部集中在配置快照中。调整只影响新订单/新申请，
 * 已生成快照不追溯（PRD D-05…D-16）。
 */
export const DEFAULT_POLICY = {
  timezone: "Asia/Shanghai",
  currency: "CNY",
  depositTiersFen: [0, 20000, 50000],
  maxCleaningCapFen: 30000,
  maxAgreedValueFen: 200000,
  minBookingLeadDays: 14,
  maxBookingLeadDays: 180,
  maxUseDays: 7,
  outboundDispatchLeadDays: 7,
  arrivalLeadDays: 3,
  returnDispatchAfterUseDays: 2,
  returnTransitDays: 3,
  cleaningFullDays: 3,
  requestReviewHours: 48,
  paymentHoldHours: 24,
  inspectionHours: 48,
  cleaningEvidenceDays: 7,
  cleaningCorrectionDays: 3,
  disputeResolutionDays: 14,
  maxPendingRequestsPerUser: 3,
  maxAddressesPerUser: 10,
  standardShippingPayer: "OWNER",
  platformCommissionFen: 0,
} as const;

export const OTP_POLICY = {
  /** 验证码有效期 5 分钟 */
  ttlSeconds: 300,
  /** 同一挑战允许错误次数 */
  maxAttempts: 5,
  /** 同手机号最小发送间隔（秒） */
  resendIntervalSeconds: 60,
  /** 同手机号每小时上限 */
  maxPerPhonePerHour: 5,
  /** 同手机号每日上限 */
  maxPerPhonePerDay: 10,
  /** 同 IP 每小时上限 */
  maxPerIpPerHour: 30,
} as const;

export const SESSION_POLICY = {
  /** 闲置 7 天过期 */
  idleSeconds: 7 * 24 * 60 * 60,
  /** 绝对 30 天过期 */
  absoluteSeconds: 30 * 24 * 60 * 60,
  /** 敏感操作的“最近验证”窗口 15 分钟 */
  recentAuthSeconds: 15 * 60,
  /** 运营后台会话 8 小时 */
  staffSeconds: 8 * 60 * 60,
  /** 运营“短期 assurance”：第二因素验证后 30 分钟内可执行后台业务，过期需重新验证 */
  staffAssuranceSeconds: 30 * 60,
  /** 同一员工连续错误验证码允许次数（超出需重新 enroll 或稍后再试） */
  totpMaxAttempts: 5,
  /** 运营后台登录要求绑定的第二因素时间步长（秒），标准 TOTP */
  totpStepSeconds: 30,
} as const;

export const SESSION_COOKIE = "jy_session";
export const CSRF_COOKIE = "jy_csrf";
export const CSRF_HEADER = "x-csrf-token";
