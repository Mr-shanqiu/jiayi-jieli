import { z } from "zod";

/**
 * 跨层请求/响应 schema 与协议常量。
 * 所有金额字段以“分”为单位的安全整数传递；日期使用 YYYY-MM-DD；时间戳使用 ISO 8601 UTC。
 */

export const CNY = "CNY" as const;
export const TIMEZONE = "Asia/Shanghai" as const;

/** 中国大陆手机号：+86 可省略，1 开头 11 位。 */
export const phoneSchema = z
  .string()
  .trim()
  .transform((value) => value.replace(/[\s-]/g, "").replace(/^\+?86/, ""))
  .pipe(z.string().regex(/^1[3-9]\d{9}$/, "请输入有效的中国大陆手机号"));

export const nicknameSchema = z
  .string()
  .trim()
  .min(2, "昵称至少 2 个字")
  .max(30, "昵称最多 30 个字")
  .refine((value) => !/[\u0000-\u001f\u007f]/.test(value), "昵称包含不允许的控制字符");

export const cityCodeSchema = z
  .string()
  .trim()
  .regex(/^\d{6}$/, "城市编码应为 6 位行政区划编码");

export const otpCodeSchema = z
  .string()
  .trim()
  .regex(/^\d{6}$/, "验证码为 6 位数字");

export const consentVersionsSchema = z
  .object({
    USER_AGREEMENT: z.string().trim().min(1).max(40),
    PRIVACY_POLICY: z.string().trim().min(1).max(40),
    BORROW_RULES: z.string().trim().min(1).max(40).optional(),
  })
  .strict();

export const otpRequestSchema = z
  .object({
    phone: phoneSchema,
    purpose: z.literal("LOGIN"),
  })
  .strict();

export const otpVerifySchema = z
  .object({
    challengeId: z.string().uuid(),
    code: otpCodeSchema,
    adultDeclared: z.boolean(),
    agreementVersions: consentVersionsSchema,
    nickname: nicknameSchema.optional(),
  })
  .strict();

export const reauthenticateSchema = z
  .object({
    challengeId: z.string().uuid(),
    code: otpCodeSchema,
  })
  .strict();

export const profilePatchSchema = z
  .object({
    expectedVersion: z.number().int().nonnegative(),
    nickname: nicknameSchema.optional(),
    cityCode: cityCodeSchema.nullable().optional(),
  })
  .strict();

export const addressInputSchema = z
  .object({
    recipient: z.string().trim().min(2, "收件人至少 2 个字").max(50),
    phone: phoneSchema,
    provinceCode: z.string().regex(/^\d{6}$/, "省级编码应为 6 位"),
    cityCode: z.string().regex(/^\d{6}$/, "市级编码应为 6 位"),
    districtCode: z.string().regex(/^\d{6}$/, "区县编码应为 6 位"),
    detail: z.string().trim().min(5, "详细地址至少 5 个字").max(200),
    isDefault: z.boolean().optional().default(false),
  })
  .strict();

export const addressPatchSchema = addressInputSchema
  .partial()
  .extend({ expectedVersion: z.number().int().nonnegative() })
  .strict();

export const phoneChangeSchema = z
  .object({
    oldChallengeId: z.string().uuid(),
    oldCode: otpCodeSchema,
    newChallengeId: z.string().uuid(),
    newCode: otpCodeSchema,
  })
  .strict();

export const accountRequestSchema = z
  .object({
    type: z.enum(["RECOVERY", "DELETE"]),
    reason: z.string().trim().min(1, "请填写原因").max(500),
  })
  .strict();

export const paginationSchema = z
  .object({
    cursor: z.string().max(512).optional(),
    limit: z.coerce.number().int().min(1).max(50).optional(),
  })
  .strict();

export type Pagination = z.infer<typeof paginationSchema>;
