import { Router } from "express";
import { z } from "zod";
import { sendData } from "../respond.ts";
import { requireActiveAccount, requireAuth, requireStaff } from "../middleware/auth.ts";
import { assertLenderVerified } from "../../services/identity.ts";
import {
  archiveSchema,
  blockSchema,
  dressDraftSchema,
  publicationSchema,
  submitSchema,
} from "../../domain/dress.ts";
import {
  addBlock,
  archiveDress,
  createDress,
  deleteDraftDress,
  getDraft,
  getRevisionForOwner,
  listBlocks,
  listOwnDresses,
  listPendingRevisions,
  patchDraft,
  removeBlock,
  reviewRevision,
  setPublication,
  submitDraft,
} from "../../services/dress.ts";

export const dressesRouter: Router = Router();

dressesRouter.get("/me/dresses", requireAuth, async (req, res) => {
  sendData(res, { items: await listOwnDresses(req.auth!.user.id) });
});

dressesRouter.post("/dresses", requireAuth, requireActiveAccount, async (req, res) => {
  // 发起出借的第一步：必须已登录（requireAuth）且实名登记已通过。
  await assertLenderVerified(req.auth!.user.id);
  const body = z.object({ title: z.string().trim().max(40).optional() }).strict().parse(req.body ?? {});
  const result = await createDress(req.auth!.user.id, body.title);
  sendData(res, result, 201);
});

dressesRouter.get("/dresses/:id/draft", requireAuth, async (req, res) => {
  sendData(res, await getDraft(String(req.params.id), req.auth!.user.id));
});

dressesRouter.patch("/dresses/:id/draft", requireAuth, requireActiveAccount, async (req, res) => {
  const body = z.object({ expectedVersion: z.number().int().nonnegative() }).and(dressDraftSchema).parse(req.body);
  const { expectedVersion, ...fields } = body;
  const result = await patchDraft({
    dressId: String(req.params.id),
    ownerId: req.auth!.user.id,
    expectedVersion,
    fields,
    requestId: req.requestId,
  });
  sendData(res, result);
});

dressesRouter.get("/dresses/:id/revision", requireAuth, async (req, res) => {
  const revisionId = typeof req.query.revisionId === "string" ? req.query.revisionId : undefined;
  sendData(res, await getRevisionForOwner(String(req.params.id), req.auth!.user.id, revisionId));
});

dressesRouter.post("/dresses/:id/submit", requireAuth, requireActiveAccount, async (req, res) => {
  const body = submitSchema.parse(req.body);
  const result = await submitDraft({
    dressId: String(req.params.id),
    ownerId: req.auth!.user.id,
    expectedVersion: body.expectedVersion,
    declarations: body.declarations,
    policyVersion: body.policyVersion,
    requestId: req.requestId,
  });
  sendData(res, result);
});

dressesRouter.post("/dresses/:id/publication", requireAuth, async (req, res) => {
  const body = publicationSchema.parse(req.body);
  const result = await setPublication({
    dressId: String(req.params.id),
    ownerId: req.auth!.user.id,
    expectedVersion: body.expectedVersion,
    acceptingRequests: body.acceptingRequests,
    requestId: req.requestId,
  });
  sendData(res, result);
});

dressesRouter.post("/dresses/:id/archive", requireAuth, async (req, res) => {
  const body = archiveSchema.parse(req.body);
  const result = await archiveDress({
    dressId: String(req.params.id),
    ownerId: req.auth!.user.id,
    expectedVersion: body.expectedVersion,
    reason: body.reason,
    requestId: req.requestId,
  });
  sendData(res, result);
});

dressesRouter.delete("/dresses/:id", requireAuth, async (req, res) => {
  await deleteDraftDress(String(req.params.id), req.auth!.user.id);
  sendData(res, { deleted: true });
});

dressesRouter.get("/dresses/:id/blocks", requireAuth, async (req, res) => {
  sendData(res, { items: await listBlocks(String(req.params.id), req.auth!.user.id) });
});

dressesRouter.post("/dresses/:id/blocks", requireAuth, async (req, res) => {
  const body = blockSchema.parse(req.body);
  const result = await addBlock({
    dressId: String(req.params.id),
    ownerId: req.auth!.user.id,
    startDate: body.startDate,
    endDateExclusive: body.endDateExclusive,
    reason: body.reason,
    requestId: req.requestId,
  });
  sendData(res, result, 201);
});

dressesRouter.delete("/dresses/:id/blocks/:blockId", requireAuth, async (req, res) => {
  await removeBlock(String(req.params.id), req.auth!.user.id, String(req.params.blockId));
  sendData(res, { deleted: true });
});

/* ------------------------------ 审核后台 ------------------------------ */

export const adminRouter: Router = Router();

adminRouter.get("/admin/dress-revisions/pending", requireAuth, requireStaff(["REVIEWER", "SUPPORT"]), async (req, res) => {
  sendData(res, { items: await listPendingRevisions(req.auth!.user.id) });
});

const reviewBodySchema = z
  .object({
    decision: z.enum(["APPROVE", "REJECT"]),
    reason: z.string().trim().max(500).optional(),
    reasonCodes: z.array(z.string().trim().max(40)).max(10).optional(),
  })
  .strict();

adminRouter.post(
  "/admin/dress-revisions/:id/review",
  requireAuth,
  requireStaff(["REVIEWER", "SUPPORT"]),
  async (req, res) => {
    const body = reviewBodySchema.parse(req.body);
    const result = await reviewRevision({
      revisionId: String(req.params.id),
      reviewerId: req.auth!.user.id,
      decision: body.decision,
      reason: body.reason,
      reasonCodes: body.reasonCodes,
      requestId: req.requestId,
    });
    sendData(res, result);
  },
);
