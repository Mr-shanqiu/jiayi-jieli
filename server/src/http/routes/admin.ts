import { Router } from "express";
import { z } from "zod";
import { sendData } from "../respond.ts";
import { AppError } from "../errors.ts";
import { requireAuth, requireRecentAuth, requireStaff, requireStaffRole } from "../middleware/auth.ts";
import { SESSION_POLICY } from "../../../../shared/protocol.ts";
import { STAFF_ROLES } from "../../../../shared/enums.ts";
import { query } from "../../db/client.ts";
import {
  approveRequest,
  confirmMfa,
  enrollMfa,
  getMfaStatus,
  liftRestriction,
  listApprovals,
  listPolicyVersions,
  rejectRequest,
  requestPolicyPublish,
  requestRoleChange,
  restrictUser,
  verifyMfa,
} from "../../services/staff.ts";
import { identityReviewSchema, listPendingIdentities, reviewIdentity } from "../../services/identity.ts";
import {
  assignCase,
  getAdminDashboard,
  getAdminOrderDetail,
  listAdminCases,
  listAdminOrders,
  listAdminReports,
  listFeaturedAdmin,
  queryAuditLogs,
  resolveCase,
  resolveReport,
  revealOrderContact,
  searchUsers,
  updateFeatured,
} from "../../services/admin.ts";
import {
  confirmSettlementEligibility,
  findSettlementForCase,
  getReconciliationDetail,
  listAdminRefunds,
  listAdminSettlements,
  listReconciliations,
  resolveReconciliationItem,
  retryRefund,
  retrySettlement,
  runReconciliation,
} from "../../services/financeAdmin.ts";
import { verifyHandoverByStaff } from "../../services/fulfillment.ts";
import { getOperationsStatus, listOperationsHistory, setOperationsPause } from "../../services/operations.ts";
import { addSeconds } from "../../util/time.ts";

/**
 * 运营工作台（T-13）：待办、订单、案件、财务队列、配置、审计、第二因素与双人复核。
 * 所有业务接口都要求完整运营门槛（角色 + 第二因素 + assurance + 8h 会话）。
 */
export const adminConsoleRouter: Router = Router();

const ALL_STAFF_ROLES = ["REVIEWER", "SUPPORT", "FINANCE"] as const;

function assuranceDeadline(session: { staffAssuranceAt: Date | null }): string | null {
  if (!session.staffAssuranceAt) return null;
  return addSeconds(session.staffAssuranceAt, SESSION_POLICY.staffAssuranceSeconds).toISOString();
}

/* ------------------------------ 第二因素 ------------------------------ */

adminConsoleRouter.get(
  "/admin/auth/mfa",
  requireAuth,
  requireStaffRole([...ALL_STAFF_ROLES]),
  async (req, res) => {
    sendData(res, {
      ...(await getMfaStatus(req.auth!.user.id)),
      assuredUntil: assuranceDeadline(req.auth!.session),
      assuranceSeconds: SESSION_POLICY.staffAssuranceSeconds,
    });
  },
);

adminConsoleRouter.post(
  "/admin/auth/mfa/enroll",
  requireAuth,
  requireStaffRole([...ALL_STAFF_ROLES]),
  requireRecentAuth,
  async (req, res) => {
    const body = z.object({ resetCode: z.string().trim().optional() }).strict().parse(req.body ?? {});
    sendData(
      res,
      await enrollMfa({ userId: req.auth!.user.id, nickname: req.auth!.user.nickname, resetCode: body.resetCode }),
      201,
    );
  },
);

adminConsoleRouter.post(
  "/admin/auth/mfa/confirm",
  requireAuth,
  requireStaffRole([...ALL_STAFF_ROLES]),
  async (req, res) => {
    const body = z.object({ code: z.string().trim().min(6).max(12) }).strict().parse(req.body);
    sendData(res, await confirmMfa({ userId: req.auth!.user.id, code: body.code }));
  },
);

adminConsoleRouter.post(
  "/admin/auth/mfa/verify",
  requireAuth,
  requireStaffRole([...ALL_STAFF_ROLES]),
  async (req, res) => {
    const body = z.object({ code: z.string().trim().min(6).max(12) }).strict().parse(req.body);
    sendData(
      res,
      await verifyMfa({ sessionId: req.auth!.session.id, userId: req.auth!.user.id, code: body.code }),
    );
  },
);

/* ------------------------------ 待办 ------------------------------ */

adminConsoleRouter.get(
  "/admin/dashboard",
  requireAuth,
  requireStaff([...ALL_STAFF_ROLES]),
  async (req, res) => {
    const roles = req.auth!.user.roles;
    const dashboard = await getAdminDashboard(roles);
    sendData(res, {
      ...dashboard,
      me: { roles, assuredUntil: assuranceDeadline(req.auth!.session) },
    });
  },
);

/* ------------------------------ 订单 ------------------------------ */

adminConsoleRouter.get(
  "/admin/orders",
  requireAuth,
  requireStaff(["SUPPORT", "FINANCE"]),
  async (req, res) => {
    const params = z
      .object({
        q: z.string().trim().max(40).optional(),
        phone: z.string().trim().max(20).optional(),
        state: z.string().trim().max(30).optional(),
        limit: z.coerce.number().int().min(1).max(100).optional(),
      })
      .parse(req.query);
    sendData(res, await listAdminOrders({ ...params, actorId: req.auth!.user.id }));
  },
);

adminConsoleRouter.get(
  "/admin/orders/:id",
  requireAuth,
  requireStaff(["SUPPORT", "FINANCE"]),
  async (req, res) => {
    sendData(
      res,
      await getAdminOrderDetail({ orderId: String(req.params.id), roles: req.auth!.user.roles, actorId: req.auth!.user.id }),
    );
  },
);

adminConsoleRouter.get(
  "/admin/orders/:id/contact",
  requireAuth,
  requireStaff(["SUPPORT"]),
  async (req, res) => {
    const params = z.object({ reason: z.string().trim().min(5).max(200) }).parse(req.query);
    sendData(res, await revealOrderContact({ orderId: String(req.params.id), actorId: req.auth!.user.id, reason: params.reason }));
  },
);

const verifyHandoverSchema = z
  .object({
    direction: z.enum(["OUTBOUND", "RETURN"]),
    evidenceIds: z.array(z.string().uuid()).min(1).max(8),
    verifiedReceivedAt: z.string().datetime({ offset: true }).optional(),
    reason: z.string().trim().min(5).max(200),
  })
  .strict();

adminConsoleRouter.post(
  "/admin/orders/:id/verify-handover",
  requireAuth,
  requireStaff(["SUPPORT"]),
  async (req, res) => {
    const body = verifyHandoverSchema.parse(req.body);
    sendData(
      res,
      await verifyHandoverByStaff({
        orderId: String(req.params.id),
        staffId: req.auth!.user.id,
        body,
        requestId: req.requestId,
      }),
    );
  },
);

/* ------------------------------ 案件与举报 ------------------------------ */

adminConsoleRouter.get(
  "/admin/cases",
  requireAuth,
  requireStaff([...ALL_STAFF_ROLES]),
  async (req, res) => {
    const params = z
      .object({
        state: z.string().trim().max(20).optional(),
        type: z.string().trim().max(40).optional(),
        assignedToMe: z.enum(["1", "true"]).optional(),
        limit: z.coerce.number().int().min(1).max(200).optional(),
      })
      .parse(req.query);
    sendData(
      res,
      await listAdminCases({
        roles: req.auth!.user.roles,
        state: params.state,
        type: params.type,
        assignedToMe: params.assignedToMe ? req.auth!.user.id : undefined,
        limit: params.limit,
      }),
    );
  },
);

adminConsoleRouter.post("/admin/cases/:id/assign", requireAuth, requireStaff(["SUPPORT"]), async (req, res) => {
  const body = z
    .object({ assigneeId: z.string().uuid(), expectedVersion: z.number().int().min(1) })
    .strict()
    .parse(req.body);
  sendData(res, await assignCase({ caseId: String(req.params.id), actorId: req.auth!.user.id, ...body }));
});

const resolveCaseSchema = z
  .object({
    resolutionCode: z.string().trim().min(2).max(40),
    reason: z.string().trim().min(5).max(300),
    evidenceIds: z.array(z.string().uuid()).max(8).optional(),
  })
  .strict();

adminConsoleRouter.post(
  "/admin/cases/:id/resolve",
  requireAuth,
  requireStaff([...ALL_STAFF_ROLES]),
  async (req, res) => {
    const body = resolveCaseSchema.parse(req.body);
    const caseRow = await query<{ type: string; resource_type: string | null; resource_id: string | null }>(
      `SELECT type, resource_type, resource_id FROM operational_cases WHERE id=$1`,
      [String(req.params.id)],
    );
    const item = caseRow.rows[0];
    if (!item) throw new AppError("RESOURCE_NOT_FOUND");
    // “人工核验”快捷路径：资格类阻断案件可同时确认结算收款人资格。
    if (
      body.resolutionCode === "ELIGIBILITY_CONFIRMED" &&
      (item.type === "SETTLEMENT_BLOCKED" || item.type === "COMPENSATION_PAYOUT")
    ) {
      if (!req.auth!.user.roles.some((role) => role === "FINANCE" || role === "SUPER_ADMIN")) {
        throw new AppError("FORBIDDEN", { message: "收款人资格核验需要财务权限。" });
      }
      const settlement = await findSettlementForCase({ resourceType: item.resource_type, resourceId: item.resource_id });
      if (!settlement) throw new AppError("ORDER_STATE_CONFLICT", { message: "找不到对应的结算记录。" });
      const eligibility = await confirmSettlementEligibility({
        settlementId: settlement.id,
        actorId: req.auth!.user.id,
        channelVerified: true,
        nameMatched: true,
        note: body.reason,
      });
      const resolved = await resolveCase({
        caseId: String(req.params.id),
        actorId: req.auth!.user.id,
        roles: req.auth!.user.roles,
        resolutionCode: body.resolutionCode,
        reason: body.reason,
        evidenceIds: body.evidenceIds,
      });
      sendData(res, { ...resolved, settlement: eligibility });
      return;
    }
    sendData(
      res,
      await resolveCase({
        caseId: String(req.params.id),
        actorId: req.auth!.user.id,
        roles: req.auth!.user.roles,
        resolutionCode: body.resolutionCode,
        reason: body.reason,
        evidenceIds: body.evidenceIds,
      }),
    );
  },
);

adminConsoleRouter.get("/admin/reports", requireAuth, requireStaff(["SUPPORT"]), async (req, res) => {
  const params = z.object({ state: z.string().trim().max(20).optional() }).parse(req.query);
  sendData(res, await listAdminReports(params));
});

adminConsoleRouter.post("/admin/reports/:id/resolve", requireAuth, requireStaff(["SUPPORT"]), async (req, res) => {
  const body = z
    .object({ decision: z.enum(["RESOLVED", "DISMISSED"]), reason: z.string().trim().min(5).max(300) })
    .strict()
    .parse(req.body);
  sendData(res, await resolveReport({ reportId: String(req.params.id), actorId: req.auth!.user.id, ...body }));
});

/* ------------------------------ 财务队列 ------------------------------ */

adminConsoleRouter.get("/admin/refunds", requireAuth, requireStaff(["FINANCE"]), async (req, res) => {
  const params = z
    .object({ state: z.string().trim().max(20).optional(), limit: z.coerce.number().int().min(1).max(200).optional() })
    .parse(req.query);
  sendData(res, await listAdminRefunds(params));
});

adminConsoleRouter.post("/admin/refunds/:id/retry", requireAuth, requireStaff(["FINANCE"]), async (req, res) => {
  const body = z.object({ reason: z.string().trim().min(5).max(200) }).strict().parse(req.body);
  sendData(res, await retryRefund({ refundId: String(req.params.id), actorId: req.auth!.user.id, reason: body.reason }));
});

adminConsoleRouter.get("/admin/settlements", requireAuth, requireStaff(["FINANCE"]), async (req, res) => {
  const params = z
    .object({ state: z.string().trim().max(20).optional(), limit: z.coerce.number().int().min(1).max(200).optional() })
    .parse(req.query);
  sendData(res, await listAdminSettlements(params));
});

adminConsoleRouter.post("/admin/settlements/:id/retry", requireAuth, requireStaff(["FINANCE"]), async (req, res) => {
  const body = z.object({ reason: z.string().trim().min(5).max(200) }).strict().parse(req.body);
  sendData(res, await retrySettlement({ settlementId: String(req.params.id), actorId: req.auth!.user.id, reason: body.reason }));
});

adminConsoleRouter.post("/admin/settlements/:id/eligibility", requireAuth, requireStaff(["FINANCE"]), async (req, res) => {
  const body = z
    .object({
      channelVerified: z.boolean(),
      nameMatched: z.boolean(),
      note: z.string().trim().min(5).max(300),
    })
    .strict()
    .parse(req.body);
  sendData(
    res,
    await confirmSettlementEligibility({ settlementId: String(req.params.id), actorId: req.auth!.user.id, ...body }),
  );
});

adminConsoleRouter.get("/admin/reconciliations", requireAuth, requireStaff(["FINANCE"]), async (req, res) => {
  const params = z.object({ limit: z.coerce.number().int().min(1).max(100).optional() }).parse(req.query);
  sendData(res, await listReconciliations(params));
});

adminConsoleRouter.post("/admin/reconciliations/run", requireAuth, requireStaff(["FINANCE"]), async (req, res) => {
  const body = z
    .object({ provider: z.string().trim().min(1).max(40), businessDate: z.string().trim().max(10) })
    .strict()
    .parse(req.body);
  sendData(res, await runReconciliation({ actorId: req.auth!.user.id, ...body }), 201);
});

adminConsoleRouter.get("/admin/reconciliations/:id", requireAuth, requireStaff(["FINANCE"]), async (req, res) => {
  sendData(res, await getReconciliationDetail(String(req.params.id)));
});

adminConsoleRouter.post(
  "/admin/reconciliation-items/:id/resolve",
  requireAuth,
  requireStaff(["FINANCE"]),
  async (req, res) => {
    const body = z
      .object({ resolutionCode: z.string().trim().min(2).max(40), reason: z.string().trim().min(5).max(300) })
      .strict()
      .parse(req.body);
    sendData(
      res,
      await resolveReconciliationItem({ itemId: String(req.params.id), actorId: req.auth!.user.id, ...body }),
    );
  },
);

/* ------------------------------ 审计 ------------------------------ */

adminConsoleRouter.get(
  "/admin/audit",
  requireAuth,
  requireStaff([...ALL_STAFF_ROLES]),
  async (req, res) => {
    const params = z
      .object({
        resourceType: z.string().trim().max(40).optional(),
        resourceId: z.string().trim().max(64).optional(),
        actorId: z.string().trim().max(64).optional(),
        action: z.string().trim().max(60).optional(),
        sensitiveOnly: z.enum(["1", "true"]).optional(),
        since: z.string().trim().max(40).optional(),
        until: z.string().trim().max(40).optional(),
        limit: z.coerce.number().int().min(1).max(200).optional(),
      })
      .parse(req.query);
    sendData(
      res,
      await queryAuditLogs({
        resourceType: params.resourceType,
        resourceId: params.resourceId,
        actorId: params.actorId,
        action: params.action,
        sensitiveOnly: !!params.sensitiveOnly,
        since: params.since,
        until: params.until,
        limit: params.limit,
      }),
    );
  },
);

/* ------------------------------ 配置：版本 / 精选 / 开关 ------------------------------ */

adminConsoleRouter.get(
  "/admin/policies",
  requireAuth,
  requireStaff([...ALL_STAFF_ROLES]),
  async (req, res) => {
    const params = z.object({ type: z.string().trim().max(40).optional() }).parse(req.query);
    const [versions, operations] = await Promise.all([
      listPolicyVersions(params),
      listOperationsHistory(),
    ]);
    sendData(res, { versions, operations });
  },
);

const policyPublishSchema = z
  .object({
    type: z.enum(["BORROW_RULES", "USER_AGREEMENT", "PRIVACY_POLICY", "PUBLIC_CONFIG", "OPERATIONS"]),
    version: z.string().trim().min(1).max(40),
    config: z.record(z.string(), z.unknown()).optional(),
    documentText: z.string().max(20_000).optional(),
    effectiveAt: z.string().datetime({ offset: true }).optional(),
    reason: z.string().trim().min(5).max(300),
  })
  .strict();

adminConsoleRouter.post(
  "/admin/policies",
  requireAuth,
  requireStaff(["SUPER_ADMIN"]),
  requireRecentAuth,
  async (req, res) => {
    const body = policyPublishSchema.parse(req.body);
    sendData(res, await requestPolicyPublish({ actorId: req.auth!.user.id, ...body }), 201);
  },
);

adminConsoleRouter.get("/admin/approvals", requireAuth, requireStaff(["SUPER_ADMIN"]), async (req, res) => {
  const params = z.object({ state: z.string().trim().max(20).optional() }).parse(req.query);
  sendData(res, await listApprovals(params));
});

adminConsoleRouter.post("/admin/approvals/:id/approve", requireAuth, requireStaff(["SUPER_ADMIN"]), async (req, res) => {
  sendData(res, await approveRequest({ approvalId: String(req.params.id), actorId: req.auth!.user.id }));
});

adminConsoleRouter.post("/admin/approvals/:id/reject", requireAuth, requireStaff(["SUPER_ADMIN"]), async (req, res) => {
  const body = z.object({ reason: z.string().trim().min(5).max(300) }).strict().parse(req.body);
  sendData(res, await rejectRequest({ approvalId: String(req.params.id), actorId: req.auth!.user.id, reason: body.reason }));
});

adminConsoleRouter.get("/admin/featured", requireAuth, requireStaff(["REVIEWER"]), async (_req, res) => {
  sendData(res, await listFeaturedAdmin());
});

adminConsoleRouter.put("/admin/featured", requireAuth, requireStaff(["REVIEWER"]), async (req, res) => {
  const body = z.object({ dressIds: z.array(z.string().uuid()).max(20) }).strict().parse(req.body);
  sendData(res, await updateFeatured({ actorId: req.auth!.user.id, dressIds: body.dressIds }));
});

adminConsoleRouter.get(
  "/admin/operations",
  requireAuth,
  requireStaff([...ALL_STAFF_ROLES]),
  async (_req, res) => {
    const [status, history] = await Promise.all([getOperationsStatus(), listOperationsHistory()]);
    sendData(res, { status, history });
  },
);

adminConsoleRouter.post(
  "/admin/operations/pause",
  requireAuth,
  requireStaff(["SUPER_ADMIN"]),
  requireRecentAuth,
  async (req, res) => {
    const body = z
      .object({ pauseNewRequests: z.boolean(), reason: z.string().trim().min(5).max(300) })
      .strict()
      .parse(req.body);
    sendData(res, await setOperationsPause({ actorId: req.auth!.user.id, ...body }));
  },
);

/* ------------------------------ 用户（限制 / 角色） ------------------------------ */

adminConsoleRouter.get("/admin/users", requireAuth, requireStaff([...ALL_STAFF_ROLES]), async (req, res) => {
  const params = z
    .object({ q: z.string().trim().max(30).optional(), phone: z.string().trim().max(20).optional() })
    .parse(req.query);
  if (!params.q && !params.phone) {
    throw new AppError("VALIDATION_FAILED", { fieldErrors: { q: "请提供昵称或手机号。" } });
  }
  sendData(res, await searchUsers({ q: params.q, phone: params.phone, actorId: req.auth!.user.id }));
});

adminConsoleRouter.post("/admin/users/:id/restrictions", requireAuth, requireStaff(["SUPPORT"]), async (req, res) => {
  const body = z
    .object({
      scope: z.enum(["NEW_BUSINESS"]).optional(),
      reason: z.string().trim().min(5).max(300),
      expiresAt: z.string().datetime({ offset: true }).nullable().optional(),
    })
    .strict()
    .parse(req.body);
  sendData(
    res,
    await restrictUser({
      actorId: req.auth!.user.id,
      targetUserId: String(req.params.id),
      scope: body.scope,
      reason: body.reason,
      expiresAt: body.expiresAt ?? null,
    }),
    201,
  );
});

adminConsoleRouter.post("/admin/users/:id/restrictions/lift", requireAuth, requireStaff(["SUPPORT"]), async (req, res) => {
  const body = z.object({ reason: z.string().trim().min(5).max(300) }).strict().parse(req.body);
  sendData(res, await liftRestriction({ actorId: req.auth!.user.id, targetUserId: String(req.params.id), reason: body.reason }));
});

adminConsoleRouter.post(
  "/admin/users/:id/roles",
  requireAuth,
  requireStaff(["SUPER_ADMIN"]),
  requireRecentAuth,
  async (req, res) => {
    const body = z
      .object({
        op: z.enum(["grant", "revoke"]),
        role: z.enum(STAFF_ROLES),
        reason: z.string().trim().min(5).max(300),
      })
      .strict()
      .parse(req.body);
    sendData(
      res,
      await requestRoleChange({
        actorId: req.auth!.user.id,
        targetUserId: String(req.params.id),
        op: body.op,
        role: body.role,
        reason: body.reason,
      }),
      201,
    );
  },
);

/* ------------------------------ 出借人实名核验 ------------------------------ */

adminConsoleRouter.get(
  "/admin/lender-identities",
  requireAuth,
  requireStaff(["REVIEWER", "SUPPORT"]),
  async (_req, res) => {
    sendData(res, { items: await listPendingIdentities() });
  },
);

adminConsoleRouter.post(
  "/admin/lender-identities/:userId/review",
  requireAuth,
  requireStaff(["REVIEWER", "SUPPORT"]),
  async (req, res) => {
    const body = identityReviewSchema.parse(req.body);
    sendData(
      res,
      await reviewIdentity({
        userId: String(req.params.userId),
        reviewerId: req.auth!.user.id,
        decision: body.decision,
        reason: body.reason,
        requestId: req.requestId,
      }),
    );
  },
);
