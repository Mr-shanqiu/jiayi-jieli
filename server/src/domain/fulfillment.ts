import { z } from "zod";

/**
 * 借还、交接与验收的请求 schema（T-10）。
 * 关键原则：可信状态只由“双方确认 / 独立核验”建立，单方声明不能直接判定签收或收回。
 */

const datePattern = /^\d{4}-\d{2}-\d{2}$/;

export const dispatchSchema = z
  .object({
    expectedVersion: z.number().int().nonnegative(),
    mode: z.enum(["SHIPPING", "SAME_CITY"]),
    carrierCode: z.string().trim().min(2).max(30).optional(),
    trackingNo: z.string().trim().min(4).max(60).optional(),
    assetIds: z.array(z.string().uuid()).min(3, "请至少上传 3 张出库照片。").max(12),
    note: z.string().trim().max(300).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.mode === "SHIPPING") {
      if (!value.carrierCode) ctx.addIssue({ code: "custom", path: ["carrierCode"], message: "快递交付需要填写承运商。" });
      if (!value.trackingNo) ctx.addIssue({ code: "custom", path: ["trackingNo"], message: "快递交付需要填写运单号。" });
    }
  });

export const receiveSchema = z
  .object({
    expectedVersion: z.number().int().nonnegative(),
    assetIds: z.array(z.string().uuid()).min(1, "请至少上传 1 张签收照片。").max(12),
    condition: z.enum(["OK", "ISSUE"]),
    issueType: z.enum(["DAMAGE", "WRONG_ITEM", "MISSING_ACCESSORY", "DIRTY", "LATE_DELIVERY", "OTHER"]).optional(),
    note: z.string().trim().max(500).optional(),
    /** 邮寄：借用者确认已实际收到（这是签收的事实来源之一）。 */
    confirmReceived: z.boolean().default(true),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.condition === "ISSUE" && !value.issueType) {
      ctx.addIssue({ code: "custom", path: ["issueType"], message: "请选择问题类型。" });
    }
    if (value.condition === "ISSUE" && (!value.note || value.note.length < 10)) {
      ctx.addIssue({ code: "custom", path: ["note"], message: "请用至少 10 个字描述问题。" });
    }
  });

export const confirmOutboundSchema = z
  .object({ expectedVersion: z.number().int().nonnegative() })
  .strict();

export const returnPlanSchema = z
  .object({
    expectedVersion: z.number().int().nonnegative(),
    mode: z.enum(["SHIPPING", "SAME_CITY"]),
    carrierCode: z.string().trim().min(2).max(30).optional(),
    prepaidTrackingNo: z.string().trim().min(4).max(60).optional(),
    pickupStartAt: z.string().datetime({ offset: true }).optional(),
    pickupEndAt: z.string().datetime({ offset: true }).optional(),
    meetingInstructions: z.string().trim().max(300).optional(),
  })
  .strict();

export const acknowledgeReturnPlanSchema = z
  .object({ expectedVersion: z.number().int().nonnegative(), planVersion: z.number().int().nonnegative() })
  .strict();

export const returnSchema = z
  .object({
    expectedVersion: z.number().int().nonnegative(),
    mode: z.enum(["SHIPPING", "SAME_CITY"]),
    carrierCode: z.string().trim().min(2).max(30).optional(),
    trackingNo: z.string().trim().min(4).max(60).optional(),
    assetIds: z.array(z.string().uuid()).min(3, "请至少上传 3 张归还照片。").max(12),
    note: z.string().trim().max(300).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.mode === "SHIPPING") {
      if (!value.carrierCode) ctx.addIssue({ code: "custom", path: ["carrierCode"], message: "快递归还需要填写承运商。" });
      if (!value.trackingNo) ctx.addIssue({ code: "custom", path: ["trackingNo"], message: "快递归还需要填写运单号。" });
    }
  });

export const receiveReturnSchema = z
  .object({
    expectedVersion: z.number().int().nonnegative(),
    assetIds: z.array(z.string().uuid()).min(3, "请至少上传 3 张收回照片。").max(12),
    /** 所有者声明收到；同城/邮寄都需要借用者确认或客服核验才形成可信收回时间。 */
    receivedAt: z.string().datetime({ offset: true }).optional(),
    note: z.string().trim().max(300).optional(),
  })
  .strict();

export const confirmReturnHandoverSchema = z
  .object({ expectedVersion: z.number().int().nonnegative(), handoverEventId: z.string().uuid() })
  .strict();

export const inspectSchema = z
  .object({
    expectedVersion: z.number().int().nonnegative(),
    result: z.enum(["PASS", "CLAIM"]),
    assetIds: z.array(z.string().uuid()).min(1, "请上传验收照片。").max(12),
    note: z.string().trim().max(500).optional(),
    claim: z
      .object({
        type: z.enum(["DAMAGE", "LOSS", "QUALITY"]),
        requestedFen: z.number().int().min(0).max(2_000_000),
        description: z.string().trim().min(10, "请描述损坏情况（至少 10 字）。").max(500),
        evidenceAssetIds: z.array(z.string().uuid()).min(2, "索赔至少需要 2 张证据照片。").max(12),
        quoteAssetIds: z.array(z.string().uuid()).max(6).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.result === "CLAIM" && !value.claim) {
      ctx.addIssue({ code: "custom", path: ["claim"], message: "提出索赔需要填写完整主张。" });
    }
  });

export const cleaningRecordSchema = z
  .object({
    expectedVersion: z.number().int().nonnegative(),
    merchantName: z.string().trim().min(2, "请填写清洗商家。").max(60),
    serviceDate: z.string().regex(datePattern, "请选择清洗日期。"),
    actualFen: z.number().int().min(0).max(2_000_000),
    invoiceAssetIds: z.array(z.string().uuid()).min(1, "请上传清洗凭证。").max(6),
    note: z.string().trim().max(300).optional(),
  })
  .strict();

export const markReadySchema = z
  .object({
    expectedVersion: z.number().int().nonnegative(),
    /** 安全检查：卫生与结构必须同时确认，否则不能恢复到可借。 */
    hygieneConfirmed: z.boolean(),
    structureConfirmed: z.boolean(),
    assetIds: z.array(z.string().uuid()).max(12).default([]),
    note: z.string().trim().max(300).optional(),
  })
  .strict();

export type DispatchInput = z.infer<typeof dispatchSchema>;
export type ReceiveInput = z.infer<typeof receiveSchema>;
export type ReturnInput = z.infer<typeof returnSchema>;
export type ReceiveReturnInput = z.infer<typeof receiveReturnSchema>;
export type InspectInput = z.infer<typeof inspectSchema>;
