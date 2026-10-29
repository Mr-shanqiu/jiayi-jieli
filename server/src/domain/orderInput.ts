import { z } from "zod";

/**
 * 申请（订单）请求 schema。金额一律不由客户端传入：总额从服务端快照计算。
 */

const datePattern = /^\d{4}-\d{2}-\d{2}$/;

export const createOrderSchema = z
  .object({
    dressId: z.string().uuid(),
    revisionId: z.string().uuid(),
    useStart: z.string().regex(datePattern, "请选择有效的使用开始日期。"),
    useEnd: z.string().regex(datePattern, "请选择有效的使用结束日期。"),
    deliveryMethod: z.enum(["SHIPPING", "SAME_CITY"]),
    addressId: z.string().uuid().optional(),
    meetupArea: z.string().trim().min(2, "请填写同城交付的大致区域。").max(60).optional(),
    applicationText: z.string().trim().min(20, "请用 20–500 字简单说明使用需求。").max(500),
    measurements: z
      .object({
        heightCm: z.number().int().min(120).max(220).optional(),
        bustCm: z.number().min(50).max(160).optional(),
        waistCm: z.number().min(40).max(150).optional(),
      })
      .strict()
      .optional(),
    acceptedPolicyVersion: z.string().trim().min(1).max(40),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.deliveryMethod === "SHIPPING" && !value.addressId) {
      ctx.addIssue({ code: "custom", path: ["addressId"], message: "快递交付需要选择收件地址。" });
    }
    if (value.deliveryMethod === "SAME_CITY" && !value.meetupArea) {
      ctx.addIssue({ code: "custom", path: ["meetupArea"], message: "同城交付需要填写大致区域。" });
    }
  });

export type CreateOrderInput = z.infer<typeof createOrderSchema>;

export const updateDeliverySchema = z
  .object({
    expectedVersion: z.number().int().nonnegative(),
    addressId: z.string().uuid().optional(),
    meetupArea: z.string().trim().min(2).max(60).optional(),
  })
  .strict();

export const rejectOrderSchema = z
  .object({ expectedVersion: z.number().int().nonnegative(), reason: z.string().trim().min(5, "请填写至少 5 个字的拒绝原因。").max(200) })
  .strict();

export const cancelOrderSchema = z
  .object({
    expectedVersion: z.number().int().nonnegative(),
    reasonCode: z.enum(["CHANGED_PLAN", "NO_LONGER_NEEDED", "FOUND_OTHER_DRESS", "OWNER_REQUEST", "OTHER"]),
    note: z.string().trim().max(200).optional(),
  })
  .strict();

export const orderVersionSchema = z.object({ expectedVersion: z.number().int().nonnegative() }).strict();
