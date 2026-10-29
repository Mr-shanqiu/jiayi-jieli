import { z } from "zod";

/**
 * 争议与质量问题（T-12）。
 *
 * 规则边界（BR-09）：
 * - 赔付上限 = min(经证实损失, 约定价值, 尚未退回押金)；服务端计算，不接受前端额度。
 * - 只接受明确数字与证据版本；沉默不等于同意，旧版本同意不能继承。
 * - 14 天未达成一致且无有效法律保全时，争议押金退回。
 * - 法律保全必须有效依据 + 明确范围 + 复审时间 + 第二人复核，单人不能扩大冻结。
 */

export const openDisputeSchema = z
  .object({
    type: z.enum(["DAMAGE", "LOSS", "QUALITY", "DELIVERY"]),
    requestedFen: z.number().int().min(1, "请填写主张金额。").max(2_000_000),
    description: z.string().trim().min(10, "请描述问题（至少 10 字）。").max(1000),
    evidenceAssetIds: z.array(z.string().uuid()).min(2, "至少需要 2 张前后对比照片。").max(12),
    quoteAssetIds: z.array(z.string().uuid()).max(6).default([]),
    accessoriesClaimed: z.array(z.string().trim().min(1).max(60)).max(20).default([]),
  })
  .strict();

export const appendEvidenceSchema = z
  .object({
    statement: z.string().trim().min(2, "请填写说明。").max(1000),
    assetIds: z.array(z.string().uuid()).min(1, "请上传证据照片。").max(12),
    role: z.enum(["OWNER", "BORROWER"]),
  })
  .strict();

export const proposeSchema = z
  .object({
    compensationFen: z.number().int().min(0).max(2_000_000),
    refundFen: z.number().int().min(0).max(2_000_000),
    rationale: z.string().trim().min(10, "请说明方案依据（至少 10 字）。").max(500),
    /** 提出人身份：当事人自提，或客服调解建议。 */
    proposedByRole: z.enum(["OWNER", "BORROWER", "STAFF"]),
  })
  .strict();

export const acceptProposalSchema = z
  .object({
    /** 明确接受哪一版；版本号不匹配不生效，旧同意不能继承（AC-089）。 */
    proposalVersion: z.number().int().min(1),
    role: z.enum(["OWNER", "BORROWER"]),
    /** 部分接受必须给出明确数字，不能把“部分接受”当成接受。 */
    acceptedCompensationFen: z.number().int().min(0).max(2_000_000).optional(),
    acceptedRefundFen: z.number().int().min(0).max(2_000_000).optional(),
    note: z.string().trim().max(500).optional(),
  })
  .strict();

export const rejectProposalSchema = z
  .object({ proposalVersion: z.number().int().min(1), role: z.enum(["OWNER", "BORROWER"]), reason: z.string().trim().min(2).max(500) })
  .strict();

export const staffResolveSchema = z
  .object({
    decision: z.enum(["SUPPORT_CLAIM", "REJECT_CLAIM", "RETURN_TO_PARTIES"]),
    approvedCompensationFen: z.number().int().min(0).max(2_000_000).optional(),
    rationale: z.string().trim().min(10, "请记录处理依据（至少 10 字）。").max(1000),
    /** 判定为正常损耗或已由清洗覆盖时，必须明确指出，避免二次分配。 */
    normalWearOrCleaningCovered: z.boolean().default(false),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.decision === "SUPPORT_CLAIM" && typeof value.approvedCompensationFen !== "number") {
      ctx.addIssue({ code: "custom", path: ["approvedCompensationFen"], message: "支持主张必须给出明确金额。" });
    }
  });

export const legalHoldSchema = z
  .object({
    reference: z.string().trim().min(4, "请填写有效依据编号。").max(200),
    scope: z.string().trim().min(4, "请说明保全范围。").max(500),
    /** 复审时间必须在未来；到期未复审时冻结自动失效，不能无限延长。 */
    reviewDueAt: z.string().datetime({ offset: true }),
  })
  .strict();

export const legalHoldReviewSchema = z
  .object({
    decision: z.enum(["APPROVE", "REJECT"]),
    note: z.string().trim().max(500).optional(),
  })
  .strict();

export const terminateFulfillmentSchema = z
  .object({
    reason: z.string().trim().min(10, "请说明终止履约的依据（至少 10 字）。").max(1000),
    evidenceAssetIds: z.array(z.string().uuid()).min(2, "请至少附上 2 张核验证据。").max(12),
    /** 实物无法再次出借时为 true；不自动恢复任何未来订单。 */
    retireDress: z.literal(true),
  })
  .strict();

export const qualityCaseSchema = z
  .object({
    resolution: z.enum(["OWNER_RESPONSIBLE", "NOT_OWNER_RESPONSIBLE", "NEEDS_MORE_EVIDENCE"]),
    /** 质量问题成立时：免收并退全部清洗费。 */
    waiveCleaningFen: z.boolean().default(false),
    rationale: z.string().trim().min(10, "请记录核验依据（至少 10 字）。").max(1000),
    evidenceAssetIds: z.array(z.string().uuid()).min(1, "请附上核验证据。").max(12),
  })
  .strict();

export type OpenDisputeInput = z.infer<typeof openDisputeSchema>;
export type ProposeInput = z.infer<typeof proposeSchema>;
export type AcceptProposalInput = z.infer<typeof acceptProposalSchema>;
