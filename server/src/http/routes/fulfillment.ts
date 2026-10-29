import { Router } from "express";
import { z } from "zod";
import { sendData } from "../respond.ts";
import { requireAuth, requireStaff } from "../middleware/auth.ts";
import {
  acknowledgeReturnPlanSchema,
  confirmOutboundSchema,
  confirmReturnHandoverSchema,
  dispatchSchema,
  inspectSchema,
  markReadySchema,
  receiveReturnSchema,
  receiveSchema,
  returnPlanSchema,
  returnSchema,
  cleaningRecordSchema,
} from "../../domain/fulfillment.ts";
import {
  acknowledgeReturnPlan,
  approveCleaningRecord,
  confirmOutboundHandover,
  confirmReturnHandover,
  dispatchOrder,
  getOrderContact,
  getOrderTimeline,
  inspectOrder,
  listPendingCleaningRecords,
  markCleaningReady,
  receiveOrder,
  receiveReturn,
  returnOrder,
  submitCleaningRecord,
  upsertReturnPlan,
} from "../../services/fulfillment.ts";

/**
 * 借还、交接、验收与清洗（T-10/T-11）。所有写接口都要求 expectedVersion，
 * 并发时以版本冲突代替静默覆盖。
 */
export const fulfillmentRouter: Router = Router();

fulfillmentRouter.post("/orders/:id/dispatch", requireAuth, async (req, res) => {
  const body = dispatchSchema.parse(req.body);
  const result = await dispatchOrder({
    orderId: String(req.params.id),
    ownerId: req.auth!.user.id,
    body,
    requestId: req.requestId,
  });
  sendData(res, result);
});

fulfillmentRouter.post("/orders/:id/receive", requireAuth, async (req, res) => {
  const body = receiveSchema.parse(req.body);
  const result = await receiveOrder({
    orderId: String(req.params.id),
    borrowerId: req.auth!.user.id,
    body,
    requestId: req.requestId,
  });
  sendData(res, result);
});

fulfillmentRouter.post("/orders/:id/confirm-outbound", requireAuth, async (req, res) => {
  const body = confirmOutboundSchema.parse(req.body);
  sendData(
    res,
    await confirmOutboundHandover({
      orderId: String(req.params.id),
      borrowerId: req.auth!.user.id,
      expectedVersion: body.expectedVersion,
    }),
  );
});

fulfillmentRouter.put("/orders/:id/return-plan", requireAuth, async (req, res) => {
  const body = returnPlanSchema.parse(req.body);
  sendData(
    res,
    await upsertReturnPlan({
      orderId: String(req.params.id),
      ownerId: req.auth!.user.id,
      body,
    }),
  );
});

fulfillmentRouter.post("/orders/:id/return-plan/acknowledge", requireAuth, async (req, res) => {
  const body = acknowledgeReturnPlanSchema.parse(req.body);
  sendData(
    res,
    await acknowledgeReturnPlan({
      orderId: String(req.params.id),
      borrowerId: req.auth!.user.id,
      expectedVersion: body.expectedVersion,
      planVersion: body.planVersion,
    }),
  );
});

fulfillmentRouter.post("/orders/:id/return", requireAuth, async (req, res) => {
  const body = returnSchema.parse(req.body);
  sendData(
    res,
    await returnOrder({ orderId: String(req.params.id), borrowerId: req.auth!.user.id, body }),
  );
});

fulfillmentRouter.post("/orders/:id/receive-return", requireAuth, async (req, res) => {
  const body = receiveReturnSchema.parse(req.body);
  sendData(
    res,
    await receiveReturn({
      orderId: String(req.params.id),
      ownerId: req.auth!.user.id,
      body,
      requestId: req.requestId,
    }),
  );
});

fulfillmentRouter.post("/orders/:id/confirm-return-handover", requireAuth, async (req, res) => {
  const body = confirmReturnHandoverSchema.parse(req.body);
  sendData(
    res,
    await confirmReturnHandover({
      orderId: String(req.params.id),
      borrowerId: req.auth!.user.id,
      expectedVersion: body.expectedVersion,
      handoverEventId: body.handoverEventId,
    }),
  );
});

fulfillmentRouter.post("/orders/:id/inspect", requireAuth, async (req, res) => {
  const body = inspectSchema.parse(req.body);
  sendData(
    res,
    await inspectOrder({
      orderId: String(req.params.id),
      ownerId: req.auth!.user.id,
      body,
      requestId: req.requestId,
    }),
  );
});

fulfillmentRouter.post("/orders/:id/cleaning", requireAuth, async (req, res) => {
  const body = cleaningRecordSchema.parse(req.body);
  sendData(
    res,
    await submitCleaningRecord({ orderId: String(req.params.id), ownerId: req.auth!.user.id, body }),
  );
});

fulfillmentRouter.post("/orders/:id/cleaning-ready", requireAuth, async (req, res) => {
  const body = markReadySchema.parse(req.body);
  sendData(
    res,
    await markCleaningReady({
      orderId: String(req.params.id),
      ownerId: req.auth!.user.id,
      expectedVersion: body.expectedVersion,
      hygieneConfirmed: body.hygieneConfirmed,
      structureConfirmed: body.structureConfirmed,
      assetIds: body.assetIds,
      note: body.note,
    }),
  );
});

fulfillmentRouter.get("/orders/:id/timeline", requireAuth, async (req, res) => {
  sendData(res, await getOrderTimeline(String(req.params.id), req.auth!.user.id));
});

fulfillmentRouter.get("/orders/:id/contact", requireAuth, async (req, res) => {
  sendData(res, await getOrderContact(String(req.params.id), req.auth!.user.id));
});

/* ------------------------------ 运营：清洗审核 ------------------------------ */

export const fulfillmentAdminRouter: Router = Router();

fulfillmentAdminRouter.get(
  "/admin/cleaning-records",
  requireAuth,
  requireStaff(["REVIEWER", "SUPPORT", "FINANCE"]),
  async (req, res) => {
    const query = z
      .object({ state: z.enum(["PENDING"]).default("PENDING"), limit: z.coerce.number().int().min(1).max(100).default(50) })
      .strict()
      .parse(req.query);
    sendData(res, { items: await listPendingCleaningRecords(query.limit) });
  },
);

fulfillmentAdminRouter.post("/admin/cleaning-records/:id/review", requireAuth, requireStaff(["REVIEWER", "SUPPORT", "FINANCE"]), async (req, res) => {
  const body = z
    .object({ decision: z.enum(["APPROVE", "REJECT"]), approvedFen: z.number().int().min(0).optional(), note: z.string().trim().max(300).optional() })
    .strict()
    .parse(req.body);
  if (body.decision === "APPROVE") {
    if (typeof body.approvedFen !== "number") {
      throw new Error("批准清洗凭证需要 approvedFen（以分为单位）。");
    }
    const result = await approveCleaningRecord({
      cleaningRecordId: String(req.params.id),
      reviewerId: req.auth!.user.id,
      approvedFen: body.approvedFen,
      requestId: req.requestId,
    });
    sendData(res, result);
    return;
  }
  const { rejectCleaningRecord } = await import("../../services/fulfillment.ts");
  sendData(
    res,
    await rejectCleaningRecord({
      cleaningRecordId: String(req.params.id),
      reviewerId: req.auth!.user.id,
      note: body.note,
      requestId: req.requestId,
    }),
  );
});
