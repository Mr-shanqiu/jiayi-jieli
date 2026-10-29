import { z } from "zod";
import { DRESS_CATEGORIES } from "../../../shared/enums.ts";

/** 礼服发布字段 schema：类型与长度在草稿阶段就校验，跨字段规则在送审时校验。 */

export const measurementsSchema = z
  .object({
    bustCm: z.number().min(50).max(160).optional(),
    waistCm: z.number().min(40).max(150).optional(),
    lengthCm: z.number().min(50).max(250).optional(),
    hipCm: z.number().min(50).max(180).optional(),
    heightMinCm: z.number().min(120).max(210).optional(),
    heightMaxCm: z.number().min(120).max(210).optional(),
    adjustable: z.boolean().optional(),
    adjustmentNote: z.string().trim().max(200).optional(),
  })
  .strict();

export const conditionSchema = z
  .object({
    purchaseYear: z.number().int().min(1990).max(2100).optional(),
    priorUseCount: z.number().int().min(0).max(999).optional(),
    conditionLevel: z.enum(["EXCELLENT", "GOOD", "FAIR"]).optional(),
    hasDefects: z.boolean().optional(),
    defectDescription: z.string().trim().max(1000).optional(),
    defectAssetIds: z.array(z.string().uuid()).max(10).optional(),
  })
  .strict();

export const accessoriesSchema = z
  .array(
    z
      .object({
        key: z.string().trim().min(1).max(40),
        name: z.string().trim().min(1).max(40),
        quantity: z.number().int().min(1).max(20),
        condition: z.string().trim().max(200).optional(),
      })
      .strict(),
  )
  .max(20);

export const deliveryMethodsSchema = z
  .array(z.enum(["SAME_CITY", "SHIPPING"]))
  .min(1, "至少选择一种交付方式");

export const dressDraftSchema = z
  .object({
    title: z.string().trim().min(4, "标题 4–40 字").max(40, "标题 4–40 字").optional(),
    category: z.enum(DRESS_CATEGORIES).optional(),
    cityCode: z.string().trim().regex(/^\d{6}$/, "请填写 6 位城市编码").optional(),
    story: z.string().trim().min(20, "故事至少 20 字").max(1000, "故事最多 1,000 字").optional(),
    sizeLabels: z.array(z.enum(["XS", "S", "M", "L", "XL", "ADJUSTABLE"])).min(1, "至少选择 1 个尺码").max(6).optional(),
    measurements: measurementsSchema.optional(),
    condition: conditionSchema.optional(),
    accessories: accessoriesSchema.optional(),
    cleaningCapFen: z.number().int().min(0).max(30000, "清洗费上限 0–300 元").optional(),
    depositFen: z
      .number()
      .int()
      .refine((value) => [0, 20000, 50000].includes(value), "押金只能为 0 / 200 / 500 元")
      .optional(),
    agreedValueFen: z.number().int().min(100).max(200000, "约定价值 1–2,000 元").optional(),
    cleaningInstructions: z.string().trim().max(1000).optional(),
    deliveryMethods: deliveryMethodsSchema.optional(),
    photoAssetIds: z.array(z.string().uuid()).max(10).optional(),
    ownerDeclarations: z
      .object({
        ownsRightToLend: z.boolean(),
        photoAuthorized: z.boolean(),
        informationTrue: z.boolean(),
        acceptsRules: z.boolean(),
        shippingPayerConfirmed: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type DressDraft = z.infer<typeof dressDraftSchema>;

export const submitSchema = z
  .object({
    expectedVersion: z.number().int().nonnegative(),
    policyVersion: z.string().trim().max(40),
    declarations: z
      .object({
        ownsRightToLend: z.literal(true),
        photoAuthorized: z.literal(true),
        informationTrue: z.literal(true),
        acceptsRules: z.literal(true),
      })
      .strict(),
  })
  .strict();

export const publicationSchema = z
  .object({ expectedVersion: z.number().int().nonnegative(), acceptingRequests: z.boolean() })
  .strict();

export const archiveSchema = z
  .object({ expectedVersion: z.number().int().nonnegative(), reason: z.string().trim().min(1).max(300) })
  .strict();

export const blockSchema = z
  .object({
    startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    endDateExclusive: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    reason: z.string().trim().min(1).max(200),
  })
  .strict();

/**
 * 送审前的完整校验（AC-018）。返回按字段聚合的错误；服务端拒绝形成待审脏数据。
 */
export function validateForSubmit(draft: {
  title?: string | null;
  category?: string | null;
  cityCode?: string | null;
  story?: string | null;
  sizeLabels?: string[] | null;
  measurements?: Record<string, unknown> | null;
  condition?: Record<string, unknown> | null;
  accessories?: unknown[] | null;
  cleaningCapFen?: number | null;
  depositFen?: number | null;
  agreedValueFen?: number | null;
  cleaningInstructions?: string | null;
  deliveryMethods?: string[] | null;
  photoAssetIds?: string[] | null;
}): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!draft.title || draft.title.trim().length < 4) errors.title = "请填写 4–40 字的礼服标题。";
  if (!draft.category) errors.category = "请选择礼服品类。";
  if (!draft.cityCode) errors.cityCode = "请填写所在城市。";
  if (!draft.story || draft.story.trim().length < 20) errors.story = "请填写至少 20 字的故事简介。";
  if (!draft.sizeLabels || draft.sizeLabels.length === 0) errors.sizeLabels = "请至少选择一个标注尺码。";

  const m = (draft.measurements ?? {}) as Record<string, unknown>;
  if (typeof m.bustCm !== "number") errors["measurements.bustCm"] = "请填写实测胸围。";
  if (typeof m.waistCm !== "number") errors["measurements.waistCm"] = "请填写实测腰围。";
  if (typeof m.lengthCm !== "number") errors["measurements.lengthCm"] = "请填写衣长。";
  if (typeof m.heightMinCm !== "number" || typeof m.heightMaxCm !== "number") {
    errors["measurements.heightMinCm"] = "请填写适合身高范围。";
  } else if ((m.heightMaxCm as number) < (m.heightMinCm as number)) {
    errors["measurements.heightMaxCm"] = "身高上限不能小于下限。";
  }

  const c = (draft.condition ?? {}) as Record<string, unknown>;
  if (typeof c.purchaseYear !== "number") errors["condition.purchaseYear"] = "请填写购买年份。";
  if (typeof c.priorUseCount !== "number") errors["condition.priorUseCount"] = "请填写使用次数（未使用填 0）。";
  if (!c.conditionLevel) errors["condition.conditionLevel"] = "请选择当前状态。";
  if (typeof c.hasDefects !== "boolean") errors["condition.hasDefects"] = "请选择是否有瑕疵。";
  if (c.hasDefects === true && (!c.defectDescription || String(c.defectDescription).trim().length < 5)) {
    errors["condition.defectDescription"] = "有瑕疵时请说明瑕疵位置与程度。";
  }
  if ((c.hasDefects === true) && (!Array.isArray(c.defectAssetIds) || c.defectAssetIds.length === 0)) {
    errors["condition.defectAssetIds"] = "请至少上传 1 张瑕疵照片。";
  }

  if (!Array.isArray(draft.accessories)) errors.accessories = "请填写配件清单，没有配件请明确写“无”。";

  if (typeof draft.cleaningCapFen !== "number") errors.cleaningCapFen = "请填写清洗费上限。";
  if (typeof draft.depositFen !== "number") errors.depositFen = "请选择押金档位。";
  if (typeof draft.agreedValueFen !== "number") errors.agreedValueFen = "请填写礼服约定价值。";
  if (
    typeof draft.agreedValueFen === "number" &&
    typeof draft.depositFen === "number" &&
    draft.agreedValueFen < draft.depositFen
  ) {
    errors.depositFen = "约定价值低于押金，请降低押金档位。";
  }
  if (!draft.cleaningInstructions || draft.cleaningInstructions.trim().length < 5) {
    errors.cleaningInstructions = "请填写洗护要求或计划洗护方式。";
  }
  if (!draft.deliveryMethods || draft.deliveryMethods.length === 0) {
    errors.deliveryMethods = "请至少选择一种交付方式。";
  }
  const photos = draft.photoAssetIds ?? [];
  if (photos.length < 4) errors.photoAssetIds = "请至少上传 4 张实拍照片。";
  if (photos.length > 10) errors.photoAssetIds = "最多上传 10 张照片。";
  return errors;
}
