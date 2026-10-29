/**
 * 跨层共享枚举。服务端、测试与后续前端类型生成都以此为准。
 * 新增值必须同步迁移约束与 PRD，不允许只在前端临时扩展。
 */

export const USER_STATUSES = ["ACTIVE", "RESTRICTED", "DELETION_PENDING", "ANONYMIZED"] as const;
export type UserStatus = (typeof USER_STATUSES)[number];

export const STAFF_ROLES = ["REVIEWER", "SUPPORT", "FINANCE", "SUPER_ADMIN"] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];

export const OTP_PURPOSES = ["LOGIN", "REAUTH", "CHANGE_PHONE_OLD", "CHANGE_PHONE_NEW"] as const;
export type OtpPurpose = (typeof OTP_PURPOSES)[number];

export const OTP_DELIVERY_STATUSES = ["PENDING", "SENT", "FAILED"] as const;
export type OtpDeliveryStatus = (typeof OTP_DELIVERY_STATUSES)[number];

export const CONSENT_TYPES = ["USER_AGREEMENT", "PRIVACY_POLICY", "BORROW_RULES"] as const;
export type ConsentType = (typeof CONSENT_TYPES)[number];

export const ACCOUNT_REQUEST_TYPES = ["RECOVERY", "DELETE"] as const;
export type AccountRequestType = (typeof ACCOUNT_REQUEST_TYPES)[number];

export const ACCOUNT_REQUEST_STATES = ["PENDING", "APPROVED", "REJECTED", "COMPLETED"] as const;
export type AccountRequestState = (typeof ACCOUNT_REQUEST_STATES)[number];

export const NOTIFICATION_TYPES = [
  "ACCOUNT_WELCOME",
  "ACCOUNT_SECURITY",
  "ACCOUNT_REQUEST",
  "ORDER_UPDATE",
  "SYSTEM",
] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export const DRESS_CATEGORIES = ["WEDDING_DRESS", "CHINESE_BRIDAL", "TOAST_DRESS"] as const;
export type DressCategory = (typeof DRESS_CATEGORIES)[number];

export const DRESS_REVIEW_STATES = ["DRAFT", "PENDING", "APPROVED", "REJECTED"] as const;
export type DressReviewState = (typeof DRESS_REVIEW_STATES)[number];

export const ASSET_PURPOSES = ["DRESS", "AVATAR", "HANDOVER", "CLEANING", "DISPUTE"] as const;
export type AssetPurpose = (typeof ASSET_PURPOSES)[number];

export const ASSET_STATES = ["PENDING", "PROCESSING", "READY", "REJECTED"] as const;
export type AssetState = (typeof ASSET_STATES)[number];

export const ASSET_VISIBILITY = ["PRIVATE", "PUBLIC_DERIVATIVE"] as const;
export type AssetVisibility = (typeof ASSET_VISIBILITY)[number];
