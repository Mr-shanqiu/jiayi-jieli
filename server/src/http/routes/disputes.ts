import { Router } from "express";
import { z } from "zod";
import { sendData } from "../respond.ts";
import { AppError } from "../errors.ts";
import { requireAuth, requireStaff } from "../middleware/auth.ts";
import {
  acceptProposalSchema,
  appendEvidenceSchema,
  legalHoldSchema,
  legalHoldReviewSchema,
  openDisputeSchema,
  proposeSchema,
  qualityCaseSchema,
  rejectProposalSchema,
  staffResolveSchema,
  terminateFulfillmentSchema,
} from "../../domain/dispute.ts";
import {
  acceptProposal,
  appendDisputeEvidence,
  getDisputeForOrder,
  listOpenDisputes,
  openDispute,
  proposeSettlement,
  recordLegalHold,
  rejectProposal,
  resolveQualityCase,
  reviewLegalHold,
  staffResolveDispute,
  terminateFulfillment,
} from "../../services/dispute.ts";

/**
 * 争议与质量问题（T-12）。
 * 参与者只能看到自己参与的争议；证据图片只给本人上传的部分可读 ID（AC-094）。
 */
export const disputeRouter: Router = Router();

disputeRouter.get("/orders/:id/dispute", requireAuth, async (req, res) => {
  const staff = req.auth!.user.roles.length > 0;
  sendData(res, await getDisputeForOrder(String(req.params.id), req.auth!.user.id, staff));
});

disputeRouter.post("/orders/:id/disputes", requireAuth, async (req, res) => {
  const body = openDisputeSchema.parse(req.body);
  sendData(
    res,
    await openDispute({ orderId: String(req.params.id), actorId: req.auth!.user.id, body, requestId: req.requestId }),
    201,
  );
});

disputeRouter.post("/disputes/:id/evidence", requireAuth, async (req, res) => {
  const body = appendEvidenceSchema.parse(req.body);
  sendData(
    res,
    await appendDisputeEvidence({ disputeId: String(req.params.id), actorId: req.auth!.user.id, body }),
    201,
  );
});

disputeRouter.post("/disputes/:id/proposals", requireAuth, async (req, res) => {
  const body = proposeSchema.parse(req.body);
  const staff = req.auth!.user.roles.length > 0;
  if (body.proposedByRole === "STAFF" && !staff) throw new AppError("FORBIDDEN", { message: "只有运营可以提交调解方案。" });
  sendData(
    res,
    await proposeSettlement({ disputeId: String(req.params.id), actorId: req.auth!.user.id, staff, body, requestId: req.requestId }),
    201,
  );
});

disputeRouter.post("/disputes/:id/proposals/:version/accept", requireAuth, async (req, res) => {
  const versionNo = z.coerce.number().int().min(1).parse(req.params.version);
  const body = acceptProposalSchema.parse(req.body);
  if (body.proposalVersion !== versionNo) {
    throw new AppError("VERSION_CONFLICT", { message: "请求路径与请求体里的方案版本不一致。" });
  }
  sendData(res, await acceptProposal({ disputeId: String(req.params.id), actorId: req.auth!.user.id, versionNo, body }));
});

disputeRouter.post("/disputes/:id/proposals/:version/reject", requireAuth, async (req, res) => {
  const versionNo = z.coerce.number().int().min(1).parse(req.params.version);
  const body = rejectProposalSchema.parse(req.body);
  if (body.proposalVersion !== versionNo) {
    throw new AppError("VERSION_CONFLICT", { message: "请求路径与请求体里的方案版本不一致。" });
  }
  sendData(res, await rejectProposal({ disputeId: String(req.params.id), actorId: req.auth!.user.id, versionNo, body }));
});

/* ------------------------------ 运营：争议处理 ------------------------------ */

export const disputeAdminRouter: Router = Router();

disputeAdminRouter.get("/admin/disputes", requireAuth, requireStaff(["SUPPORT", "FINANCE"]), async (req, res) => {
  const query = z.object({ limit: z.coerce.number().int().min(1).max(100).default(50) }).strict().parse(req.query);
  sendData(res, { items: await listOpenDisputes(query.limit) });
});

disputeAdminRouter.post("/admin/disputes/:id/resolve", requireAuth, requireStaff(["SUPPORT"]), async (req, res) => {
  const body = staffResolveSchema.parse(req.body);
  sendData(
    res,
    await staffResolveDispute({
      disputeId: String(req.params.id),
      staffId: req.auth!.user.id,
      body,
      requestId: req.requestId,
    }),
  );
});

disputeAdminRouter.post("/admin/disputes/:id/legal-hold", requireAuth, requireStaff(["SUPPORT", "FINANCE"]), async (req, res) => {
  const body = legalHoldSchema.parse(req.body);
  sendData(
    res,
    await recordLegalHold({
      disputeId: String(req.params.id),
      staffId: req.auth!.user.id,
      body,
      requestId: req.requestId,
    }),
    201,
  );
});

disputeAdminRouter.post("/admin/disputes/:id/legal-hold/review", requireAuth, requireStaff(["SUPPORT", "FINANCE"]), async (req, res) => {
  const body = legalHoldReviewSchema.parse(req.body);
  sendData(
    res,
    await reviewLegalHold({
      disputeId: String(req.params.id),
      staffId: req.auth!.user.id,
      body,
      requestId: req.requestId,
    }),
  );
});

disputeAdminRouter.post("/admin/orders/:id/quality-case", requireAuth, requireStaff(["SUPPORT"]), async (req, res) => {
  const body = qualityCaseSchema.parse(req.body);
  sendData(
    res,
    await resolveQualityCase({
      orderId: String(req.params.id),
      staffId: req.auth!.user.id,
      body,
      requestId: req.requestId,
    }),
  );
});

disputeAdminRouter.post("/admin/orders/:id/terminate-fulfillment", requireAuth, requireStaff(["SUPPORT"]), async (req, res) => {
  const body = terminateFulfillmentSchema.parse(req.body);
  sendData(
    res,
    await terminateFulfillment({
      orderId: String(req.params.id),
      staffId: req.auth!.user.id,
      body,
      requestId: req.requestId,
    }),
  );
});
