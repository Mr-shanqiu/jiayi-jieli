import type { PoolClient } from "pg";
import { query, withTransaction } from "../db/client.ts";
import { AppError } from "../http/errors.ts";
import { DEFAULT_POLICY } from "../../../shared/protocol.ts";
import { writeOrderEvent } from "../domain/order.ts";
import type {
  DispatchInput,
  InspectInput,
  ReceiveInput,
  ReceiveReturnInput,
  ReturnInput,
} from "../domain/fulfillment.ts";
import { writeAudit } from "./audit.ts";
import { notify } from "./notify.ts";
import { addHours, isoDate } from "../util/time.ts";
import { postLedger, requestRefund, settleCleaning } from "./funds.ts";
import { openDispute } from "./dispute.ts";
import { decryptAddress } from "../crypto/pii.ts";

/**
 * 借还与验收（T-10）。
 *
 * 可信性原则：
 * 1. 单方声明不构成“已签收 / 已收回”；可信时间只来自对方账号确认或客服基于独立证据核验。
 * 2. 48h 验收倒计时从**可信收回时间**开始，不看所有者声明的 receivedAt（AC-072）。
 * 3. 验收通过立即发起全部押金退款，主流程进入 CLEANING，不等清洗结算（AC-073）。
 * 4. 发出/送达/归还等照片只能追加，不能覆盖历史；照片必须属于本单参与者且处理完成。
 * 5. 清洗完成后必须同时确认卫生与结构安全，才能恢复 READY（AC-082）。
 */

interface OrderLockRow {
  id: string;
  order_no: string;
  borrower_id: string;
  owner_id: string;
  dress_id: string;
  state: string;
  version: string;
  use_start: string;
  use_end: string;
  expected_return_at: string;
  return_ship_by: string;
  quote_snapshot_json: {
    cleaningCapFen: number;
    depositFen: number;
    totalFen: number;
    deliveryMethod?: string;
    policyVersion?: string;
  };
  delivery_snapshot_ciphertext: string | null;
}

const ORDER_LOCK_COLUMNS = `id, order_no, borrower_id, owner_id, dress_id, state, version,
  use_start::text AS use_start, use_end::text AS use_end, expected_return_at::text AS expected_return_at,
  return_ship_by::text AS return_ship_by, quote_snapshot_json, delivery_snapshot_ciphertext`;

async function lockOrder(client: PoolClient, orderId: string): Promise<OrderLockRow> {
  const result = await client.query<OrderLockRow>(
    `SELECT ${ORDER_LOCK_COLUMNS} FROM orders WHERE id=$1 FOR UPDATE`,
    [orderId],
  );
  const row = result.rows[0];
  if (!row) throw new AppError("RESOURCE_NOT_FOUND");
  return row;
}

function assertVersion(row: OrderLockRow, expected: number): void {
  if (Number(row.version) !== expected) throw new AppError("VERSION_CONFLICT");
}

/** 照片必须是调用者自己的、已处理完成的 HANDOVER 素材，且不超过本单上限。 */
async function assertAssets(client: PoolClient, ownerId: string, assetIds: string[], purpose: "HANDOVER" | "CLEANING" | "DISPUTE") {
  if (assetIds.length === 0) return;
  const unique = [...new Set(assetIds)];
  const rows = await client.query<{ id: string; state: string; purpose: string; owner_id: string }>(
    `SELECT id, state, purpose, owner_id FROM assets WHERE id = ANY($1::uuid[])`,
    [unique],
  );
  const byId = new Map(rows.rows.map((row) => [row.id, row]));
  for (const id of unique) {
    const asset = byId.get(id);
    if (!asset || asset.owner_id !== ownerId) throw new AppError("ASSET_NOT_OWNED");
    if (asset.state !== "READY") throw new AppError("ASSET_NOT_READY");
    if (asset.purpose !== purpose) {
      throw new AppError("VALIDATION_FAILED", { fieldErrors: { assetIds: "照片用途与本步骤不符。" } });
    }
  }
}

/** 追加交接事件；event_type 区分声明/确认/核验，历史只增不改。 */
async function appendHandover(
  client: PoolClient,
  input: {
    orderId: string;
    direction: "OUTBOUND" | "RETURN";
    mode: "SHIPPING" | "SAME_CITY";
    actorId: string;
    eventType: string;
    carrierCode?: string | null;
    trackingNo?: string | null;
    assetIds?: string[];
    note?: string | null;
    occurredAt?: Date;
  },
): Promise<string> {
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO handover_events
      (order_id, direction, mode, actor_id, carrier_code, tracking_no, asset_ids, note, event_type, claimed_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7::uuid[],$8,$9,$10)
     RETURNING id`,
    [
      input.orderId,
      input.direction,
      input.mode,
      input.actorId,
      input.carrierCode ?? null,
      input.trackingNo ?? null,
      input.assetIds ?? [],
      input.note ?? null,
      input.eventType,
      (input.occurredAt ?? new Date()).toISOString(),
    ],
  );
  return inserted.rows[0]!.id;
}

/* ------------------------------ 发出 ------------------------------ */

export async function dispatchOrder(input: {
  orderId: string;
  ownerId: string;
  body: DispatchInput;
  now?: Date;
  requestId?: string;
}) {
  return withTransaction(async (client) => {
    const order = await lockOrder(client, input.orderId);
    if (order.owner_id !== input.ownerId) throw new AppError("RESOURCE_NOT_FOUND");
    assertVersion(order, input.body.expectedVersion);
    if (order.state !== "CONFIRMED") {
      throw new AppError("ORDER_STATE_CONFLICT", {
        message: order.state === "OUTBOUND" ? "这笔订单已经发出。" : "只有已确认且未发出的订单可以发货。",
      });
    }
    await assertAssets(client, input.ownerId, input.body.assetIds, "HANDOVER");

    const dress = await client.query<{ physical_state: string; archived_at: Date | null }>(
      `SELECT physical_state, archived_at FROM dresses WHERE id=$1 FOR UPDATE`,
      [order.dress_id],
    );
    const dressRow = dress.rows[0]!;
    if (dressRow.archived_at) throw new AppError("ORDER_STATE_CONFLICT", { message: "礼服已归档，不能发出。" });
    if (dressRow.physical_state !== "READY") {
      throw new AppError("ORDER_STATE_CONFLICT", {
        message: `礼服当前状态为 ${dressRow.physical_state}，实物不在可发出状态；未来订单不会自动删除，请联系运营处理。`,
      });
    }

    await client.query(`UPDATE orders SET state='OUTBOUND', version=version+1 WHERE id=$1`, [order.id]);
    await client.query(`UPDATE dresses SET physical_state='IN_CIRCULATION', version=version+1 WHERE id=$1`, [order.dress_id]);
    await client.query(
      `UPDATE reservations SET state='ACTIVE' WHERE order_id=$1 AND state IN ('HOLD','CONFIRMED')`,
      [order.id],
    );
    const handoverId = await appendHandover(client, {
      orderId: order.id,
      direction: "OUTBOUND",
      mode: input.body.mode,
      actorId: input.ownerId,
      eventType: "OUTBOUND_DISPATCHED",
      carrierCode: input.body.carrierCode,
      trackingNo: input.body.trackingNo,
      assetIds: input.body.assetIds,
      note: input.body.note,
      occurredAt: input.now,
    });
    await writeOrderEvent(client, {
      orderId: order.id,
      eventKey: `order-dispatched:${order.id}`,
      fromState: "CONFIRMED",
      toState: "OUTBOUND",
      eventType: "ORDER_DISPATCHED",
      actorType: "USER",
      actorId: input.ownerId,
      reason: input.body.mode,
    });
    await notify(client, {
      userId: order.borrower_id,
      eventKey: `order-dispatched:${order.id}`,
      title: "礼服已发出",
      body:
        input.body.mode === "SHIPPING"
          ? `衣主已寄出（${input.body.carrierCode} ${input.body.trackingNo}）。收到后请确认并上传签收照片。`
          : "衣主已按约定完成同城交接。请在你的账号里确认收到，单方声明不会被视为已签收。",
      targetPath: "/me/borrowing",
    });
    await writeAudit(
      {
        actorId: input.ownerId,
        actorType: "USER",
        action: "ORDER_DISPATCHED",
        resourceType: "order",
        resourceId: order.id,
        requestId: input.requestId,
      },
      client,
    );
    return { state: "OUTBOUND", handoverEventId: handoverId };
  });
}

/* ------------------------------ 签收 ------------------------------ */

export async function receiveOrder(input: {
  orderId: string;
  borrowerId: string;
  body: ReceiveInput;
  now?: Date;
  requestId?: string;
}) {
  const now = input.now ?? new Date();
  return withTransaction(async (client) => {
    const order = await lockOrder(client, input.orderId);
    if (order.borrower_id !== input.borrowerId) throw new AppError("RESOURCE_NOT_FOUND");
    assertVersion(order, input.body.expectedVersion);
    if (order.state !== "OUTBOUND") {
      throw new AppError("ORDER_STATE_CONFLICT", {
        message: order.state === "CONFIRMED" ? "衣主还没有发出礼服。" : "当前订单不在等待签收状态。",
      });
    }
    await assertAssets(client, input.borrowerId, input.body.assetIds, "HANDOVER");

    const handoverId = await appendHandover(client, {
      orderId: order.id,
      direction: "OUTBOUND",
      mode: "SHIPPING",
      actorId: input.borrowerId,
      eventType: input.body.condition === "OK" ? "OUTBOUND_RECEIVED_OK" : "OUTBOUND_RECEIVED_ISSUE",
      assetIds: input.body.assetIds,
      note: input.body.note,
      occurredAt: now,
    });
    // 借用者本人在账号中确认收到：这是邮寄签收的可信事实来源（AC-069）。
    await client.query(
      `UPDATE handover_events SET counterpart_confirmed_at=$2 WHERE order_id=$1 AND direction='OUTBOUND'
         AND counterpart_confirmed_at IS NULL AND event_type IN ('OUTBOUND_DISPATCHED','OUTBOUND_RECEIVED_ISSUE','OUTBOUND_RECEIVED_OK')`,
      [order.id, now.toISOString()],
    );
    await client.query(`UPDATE orders SET state='IN_USE', version=version+1 WHERE id=$1`, [order.id]);
    await writeOrderEvent(client, {
      orderId: order.id,
      eventKey: `order-received:${order.id}`,
      fromState: "OUTBOUND",
      toState: "IN_USE",
      eventType: input.body.condition === "OK" ? "ORDER_RECEIVED" : "ORDER_RECEIVED_WITH_ISSUE",
      actorType: "USER",
      actorId: input.borrowerId,
      reason: input.body.issueType,
    });
    if (input.body.condition === "ISSUE") {
      await client.query(
        `INSERT INTO operational_cases (type, resource_type, resource_id, priority, due_at, resolution)
         VALUES ('QUALITY_ISSUE_REPORTED','order',$1,20,$2,$3)`,
        [order.id, addHours(now, 24).toISOString(), input.body.issueType ?? "OTHER"],
      );
      await notify(client, {
        userId: order.owner_id,
        eventKey: `order-issue-reported:${order.id}`,
        title: "借用者反馈收到时有问题",
        body: "对方已上传照片并记录问题，运营会介入；订单进入使用中，问题会单独跟进。",
        targetPath: "/me/lending",
      });
    }
    await notify(client, {
      userId: order.owner_id,
      eventKey: `order-received-owner:${order.id}`,
      title: input.body.condition === "OK" ? "借用者已签收" : "借用者已签收但反馈问题",
      body:
        input.body.condition === "OK"
          ? "礼服已在使用中，请按约定时间接收归还。"
          : "对方已记录问题，运营会联系双方处理；请保留出库照片与物流记录。",
      targetPath: "/me/lending",
    });
    return { state: "IN_USE", handoverEventId: handoverId, issue: input.body.condition === "ISSUE" };
  });
}

/** 同城：借用者确认与所有者当面完成交接（AC-070）。 */
export async function confirmOutboundHandover(input: {
  orderId: string;
  borrowerId: string;
  expectedVersion: number;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  return withTransaction(async (client) => {
    const order = await lockOrder(client, input.orderId);
    if (order.borrower_id !== input.borrowerId) throw new AppError("RESOURCE_NOT_FOUND");
    assertVersion(order, input.expectedVersion);
    if (order.state !== "OUTBOUND") throw new AppError("ORDER_STATE_CONFLICT", { message: "当前订单不在等待签收状态。" });
    const handover = await client.query<{ id: string }>(
      `SELECT id FROM handover_events WHERE order_id=$1 AND direction='OUTBOUND' AND event_type='OUTBOUND_DISPATCHED'
       ORDER BY created_at DESC LIMIT 1`,
      [order.id],
    );
    if (!handover.rowCount) throw new AppError("ORDER_STATE_CONFLICT", { message: "还没有可确认的交接记录。" });
    await client.query(`UPDATE handover_events SET counterpart_confirmed_at=$2 WHERE id=$1`, [
      handover.rows[0]!.id,
      now.toISOString(),
    ]);
    await client.query(`UPDATE orders SET state='IN_USE', version=version+1 WHERE id=$1`, [order.id]);
    await writeOrderEvent(client, {
      orderId: order.id,
      eventKey: `order-handover-confirmed:${order.id}`,
      fromState: "OUTBOUND",
      toState: "IN_USE",
      eventType: "OUTBOUND_HANDOVER_CONFIRMED",
      actorType: "USER",
      actorId: input.borrowerId,
    });
    await notify(client, {
      userId: order.owner_id,
      eventKey: `order-handover-confirmed-owner:${order.id}`,
      title: "借用者已确认收到礼服",
      body: "双方确认的同城交接已生效，礼服进入使用中。",
      targetPath: "/me/lending",
    });
    return { state: "IN_USE" };
  });
}

/* ------------------------------ 归还 ------------------------------ */

/** 所有者提供返程安排（不自动调用承运商扣费）。 */
export async function upsertReturnPlan(input: {
  orderId: string;
  ownerId: string;
  body: {
    expectedVersion: number;
    mode: "SHIPPING" | "SAME_CITY";
    carrierCode?: string;
    prepaidTrackingNo?: string;
    pickupStartAt?: string;
    pickupEndAt?: string;
    meetingInstructions?: string;
  };
}) {
  return withTransaction(async (client) => {
    const order = await lockOrder(client, input.orderId);
    if (order.owner_id !== input.ownerId) throw new AppError("RESOURCE_NOT_FOUND");
    assertVersion(order, input.body.expectedVersion);
    if (!["IN_USE", "RETURNING"].includes(order.state)) {
      throw new AppError("ORDER_STATE_CONFLICT", { message: "只有使用中或归还中的订单可以安排返程。" });
    }
    const existing = await client.query<{ version: string }>(`SELECT version FROM return_plans WHERE order_id=$1 FOR UPDATE`, [
      order.id,
    ]);
    const encrypted = input.body.meetingInstructions
      ? (await import("../crypto/pii.ts")).encryptAddress(input.body.meetingInstructions)
      : null;
    if (existing.rowCount) {
      await client.query(
        `UPDATE return_plans SET mode=$2, carrier_code=$3, prepaid_tracking_no=$4, pickup_start_at=$5, pickup_end_at=$6,
           meeting_instructions_ciphertext=COALESCE($7, meeting_instructions_ciphertext), status='PROVIDED',
           owner_confirmed_at=now(), borrower_acknowledged_at=NULL, version=version+1, updated_at=now()
         WHERE order_id=$1`,
        [
          order.id,
          input.body.mode,
          input.body.carrierCode ?? null,
          input.body.prepaidTrackingNo ?? null,
          input.body.pickupStartAt ?? null,
          input.body.pickupEndAt ?? null,
          encrypted,
        ],
      );
    } else {
      await client.query(
        `INSERT INTO return_plans (order_id, mode, carrier_code, prepaid_tracking_no, pickup_start_at, pickup_end_at,
           meeting_instructions_ciphertext, status, owner_confirmed_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'PROVIDED',now())`,
        [
          order.id,
          input.body.mode,
          input.body.carrierCode ?? null,
          input.body.prepaidTrackingNo ?? null,
          input.body.pickupStartAt ?? null,
          input.body.pickupEndAt ?? null,
          encrypted,
        ],
      );
    }
    await client.query(`UPDATE orders SET version=version+1 WHERE id=$1`, [order.id]);
    const plan = await client.query<{ version: string }>(`SELECT version FROM return_plans WHERE order_id=$1`, [order.id]);
    await writeOrderEvent(client, {
      orderId: order.id,
      eventKey: `order-return-plan:${order.id}:${plan.rows[0]!.version}`,
      fromState: order.state,
      toState: order.state,
      eventType: "RETURN_PLAN_PROVIDED",
      actorType: "USER",
      actorId: input.ownerId,
    });
    await notify(client, {
      userId: order.borrower_id,
      eventKey: `order-return-plan:${order.id}:${plan.rows[0]!.version}`,
      title: "衣主提供了归还安排",
      body: "请查看归还方式并在页面上确认；不方便时联系运营，不要默认视为同意。",
      targetPath: "/me/borrowing",
    });
    return { planVersion: Number(plan.rows[0]!.version), status: "PROVIDED" };
  });
}

export async function acknowledgeReturnPlan(input: {
  orderId: string;
  borrowerId: string;
  expectedVersion: number;
  planVersion: number;
}) {
  return withTransaction(async (client) => {
    const order = await lockOrder(client, input.orderId);
    if (order.borrower_id !== input.borrowerId) throw new AppError("RESOURCE_NOT_FOUND");
    assertVersion(order, input.expectedVersion);
    const plan = await client.query<{ version: string; status: string }>(
      `SELECT version, status FROM return_plans WHERE order_id=$1 FOR UPDATE`,
      [order.id],
    );
    const row = plan.rows[0];
    if (!row) throw new AppError("ORDER_STATE_CONFLICT", { message: "衣主还没有提供归还安排。" });
    if (Number(row.version) !== input.planVersion) throw new AppError("VERSION_CONFLICT", { message: "归还安排已更新，请刷新后再确认。" });
    await client.query(
      `UPDATE return_plans SET status='ACKNOWLEDGED', borrower_acknowledged_at=now(), updated_at=now() WHERE order_id=$1`,
      [order.id],
    );
    await client.query(`UPDATE orders SET version=version+1 WHERE id=$1`, [order.id]);
    await notify(client, {
      userId: order.owner_id,
      eventKey: `order-return-plan-ack:${order.id}:${input.planVersion}`,
      title: "借用者已确认归还安排",
      body: "请按安排接收归还；收到后上传照片并声明收回。",
      targetPath: "/me/lending",
    });
    return { status: "ACKNOWLEDGED" };
  });
}

export async function returnOrder(input: {
  orderId: string;
  borrowerId: string;
  body: ReturnInput;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  return withTransaction(async (client) => {
    const order = await lockOrder(client, input.orderId);
    if (order.borrower_id !== input.borrowerId) throw new AppError("RESOURCE_NOT_FOUND");
    assertVersion(order, input.body.expectedVersion);
    if (order.state !== "IN_USE") throw new AppError("ORDER_STATE_CONFLICT", { message: "当前订单不在使用中，不能发起归还。" });
    await assertAssets(client, input.borrowerId, input.body.assetIds, "HANDOVER");

    const overdue = isoDate(now) > order.return_ship_by;
    await client.query(`UPDATE orders SET state='RETURNING', version=version+1 WHERE id=$1`, [order.id]);
    const handoverId = await appendHandover(client, {
      orderId: order.id,
      direction: "RETURN",
      mode: input.body.mode,
      actorId: input.borrowerId,
      eventType: "RETURN_SHIPPED",
      carrierCode: input.body.carrierCode,
      trackingNo: input.body.trackingNo,
      assetIds: input.body.assetIds,
      note: input.body.note,
      occurredAt: now,
    });
    await writeOrderEvent(client, {
      orderId: order.id,
      eventKey: `order-returning:${order.id}`,
      fromState: "IN_USE",
      toState: "RETURNING",
      eventType: overdue ? "ORDER_RETURNED_OVERDUE" : "ORDER_RETURNED",
      actorType: "USER",
      actorId: input.borrowerId,
      reason: overdue ? "OVERDUE_RETURN" : undefined,
    });
    await notify(client, {
      userId: order.owner_id,
      eventKey: `order-returning:${order.id}`,
      title: "借用者已寄回礼服",
      body:
        input.body.mode === "SHIPPING"
          ? `运单：${input.body.carrierCode} ${input.body.trackingNo}。收到后请上传照片并声明收回。`
          : "借用者已声明归还，请在你们约定的地点当面收回并上传照片。",
      targetPath: "/me/lending",
    });
    if (overdue) {
      await client.query(
        `INSERT INTO operational_cases (type, resource_type, resource_id, priority, due_at)
         VALUES ('OVERDUE_RETURN','order',$1,30,now()) ON CONFLICT DO NOTHING`,
        [order.id],
      );
    }
    return { state: "RETURNING", handoverEventId: handoverId, overdue };
  });
}

/**
 * 所有者声明收回。返回 pendingConfirmation=true：借用者确认或客服核验后，
 * 才建立可信收回时间并开始 48h 验收计时（AC-072）。
 */
export async function receiveReturn(input: {
  orderId: string;
  ownerId: string;
  body: ReceiveReturnInput;
  now?: Date;
  requestId?: string;
}) {
  const now = input.now ?? new Date();
  return withTransaction(async (client) => {
    const order = await lockOrder(client, input.orderId);
    if (order.owner_id !== input.ownerId) throw new AppError("RESOURCE_NOT_FOUND");
    assertVersion(order, input.body.expectedVersion);
    if (order.state !== "RETURNING") {
      throw new AppError("ORDER_STATE_CONFLICT", { message: "只有归还运输中的订单可以声明收回。" });
    }
    if (input.body.receivedAt) {
      const claimed = new Date(input.body.receivedAt);
      if (claimed.getTime() > now.getTime() + 5 * 60_000) {
        throw new AppError("VALIDATION_FAILED", { fieldErrors: { receivedAt: "收回时间不能晚于当前时间。" } });
      }
    }
    await assertAssets(client, input.ownerId, input.body.assetIds, "HANDOVER");
    const handoverId = await appendHandover(client, {
      orderId: order.id,
      direction: "RETURN",
      mode: "SHIPPING",
      actorId: input.ownerId,
      eventType: "RETURN_RECEIVED_CLAIMED",
      assetIds: input.body.assetIds,
      note: input.body.note,
      occurredAt: now,
    });
    await client.query(`UPDATE orders SET version=version+1 WHERE id=$1`, [order.id]);
    await writeOrderEvent(client, {
      orderId: order.id,
      eventKey: `order-return-claimed:${order.id}`,
      fromState: "RETURNING",
      toState: "RETURNING",
      eventType: "RETURN_RECEIVED_CLAIMED",
      actorType: "USER",
      actorId: input.ownerId,
    });
    await notify(client, {
      userId: order.borrower_id,
      eventKey: `order-return-claimed:${order.id}`,
      title: "衣主声明已收回礼服",
      body: "请在你的账号里确认这次交接；确认前验收倒计时不会开始。",
      targetPath: "/me/borrowing",
    });
    return { state: "RETURNING", handoverEventId: handoverId, pendingConfirmation: true };
  });
}

/** 借用者确认同一次收回交接：建立可信收回时间并进入验收（AC-070/072）。 */
export async function confirmReturnHandover(input: {
  orderId: string;
  borrowerId: string;
  expectedVersion: number;
  handoverEventId: string;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  return withTransaction(async (client) => {
    const order = await lockOrder(client, input.orderId);
    if (order.borrower_id !== input.borrowerId) throw new AppError("RESOURCE_NOT_FOUND");
    assertVersion(order, input.expectedVersion);
    if (order.state !== "RETURNING") throw new AppError("ORDER_STATE_CONFLICT", { message: "当前订单不在归还中。" });
    const handover = await client.query<{ id: string; direction: string; counterpart_confirmed_at: Date | null }>(
      `SELECT id, direction, counterpart_confirmed_at FROM handover_events WHERE id=$1 AND order_id=$2 FOR UPDATE`,
      [input.handoverEventId, order.id],
    );
    const row = handover.rows[0];
    if (!row || row.direction !== "RETURN") throw new AppError("RESOURCE_NOT_FOUND");
    if (row.counterpart_confirmed_at) {
      throw new AppError("ORDER_STATE_CONFLICT", { message: "这次交接已经确认过了。" });
    }
    await client.query(`UPDATE handover_events SET counterpart_confirmed_at=$2 WHERE id=$1`, [row.id, now.toISOString()]);
    const deadline = addHours(now, DEFAULT_POLICY.inspectionHours);
    await client.query(
      `INSERT INTO inspections (order_id, return_received_at, deadline_at, state)
       VALUES ($1,$2,$3,'PENDING')
       ON CONFLICT (order_id) DO NOTHING`,
      [order.id, now.toISOString(), deadline.toISOString()],
    );
    await client.query(`UPDATE orders SET state='INSPECTING', version=version+1 WHERE id=$1`, [order.id]);
    await client.query(
      `UPDATE dresses SET physical_state='CLEANING', version=version+1 WHERE id=$1 AND physical_state='IN_CIRCULATION'`,
      [order.dress_id],
    );
    await client.query(
      `INSERT INTO scheduled_jobs (job_key, job_type, resource_id, due_at, payload)
       VALUES ($1,'INSPECTION_DEADLINE',$2,$3,$4) ON CONFLICT (job_key) DO NOTHING`,
      [`inspection-deadline:${order.id}`, order.id, deadline.toISOString(), JSON.stringify({ orderId: order.id })],
    );
    await writeOrderEvent(client, {
      orderId: order.id,
      eventKey: `order-return-confirmed:${order.id}`,
      fromState: "RETURNING",
      toState: "INSPECTING",
      eventType: "RETURN_HANDOVER_CONFIRMED",
      actorType: "USER",
      actorId: input.borrowerId,
    });
    await notify(client, {
      userId: order.owner_id,
      eventKey: `order-return-confirmed-owner:${order.id}`,
      title: "借用者已确认你收回礼服",
      body: `请在 ${isoDate(deadline)} 前完成验收；逾期系统会按规则处理押金。`,
      targetPath: "/me/lending",
    });
    return { state: "INSPECTING", deadlineAt: deadline.toISOString() };
  });
}

/* ------------------------------ 验收 ------------------------------ */

/**
 * 验收：PASS 立即发起全部押金退款并进入清洗；CLAIM 需完整证据，保留押金争议部分。
 * 与超时任务并发时只允许一方生效：状态机与行锁保证幂等（AC-075）。
 */
export async function inspectOrder(input: {
  orderId: string;
  ownerId: string;
  body: InspectInput;
  now?: Date;
  requestId?: string;
}) {
  const now = input.now ?? new Date();
  const prepared = await withTransaction(async (client) => {
    const order = await lockOrder(client, input.orderId);
    if (order.owner_id !== input.ownerId) throw new AppError("RESOURCE_NOT_FOUND");
    assertVersion(order, input.body.expectedVersion);
    if (order.state !== "INSPECTING") throw new AppError("ORDER_STATE_CONFLICT", { message: "当前订单不在验收中。" });
    const inspection = await client.query<{ id: string; state: string }>(
      `SELECT id, state FROM inspections WHERE order_id=$1 FOR UPDATE`,
      [order.id],
    );
    const row = inspection.rows[0];
    if (!row) throw new AppError("ORDER_STATE_CONFLICT", { message: "还没有可信收回时间，不能验收。" });
    if (row.state !== "PENDING") throw new AppError("ORDER_STATE_CONFLICT", { message: "这笔订单已经完成验收。" });

    if (input.body.result === "CLAIM") {
      const claim = input.body.claim!;
      // 证据完整性：必须有自己的、已处理的照片，且金额不超过押金（AC-085）。
      await assertAssets(client, input.ownerId, input.body.assetIds, "HANDOVER");
      await assertAssets(client, input.ownerId, claim.evidenceAssetIds, "DISPUTE");
      if (claim.requestedFen > Number(order.quote_snapshot_json.depositFen)) {
        throw new AppError("DISPUTE_AMOUNT_INVALID", { message: "索赔金额不能超过押金。" });
      }
    }

    await client.query(`UPDATE inspections SET state=$2, inspected_by=$3, inspected_at=$4, asset_ids=$5, note=$6 WHERE id=$1`, [
      row.id,
      input.body.result === "PASS" ? "PASSED" : "CLAIMED",
      input.ownerId,
      now.toISOString(),
      input.body.assetIds,
      input.body.note ?? null,
    ]);
    await client.query(`UPDATE orders SET state='CLEANING', version=version+1 WHERE id=$1`, [order.id]);
    return { order, inspectionId: row.id };
  });

  // 押金退款在事务外发起（渠道调用）；失败由任务与运营队列跟进，不回滚验收事实。
  const depositFen = Number(prepared.order.quote_snapshot_json.depositFen);
  let refundTotal = 0;
  if (input.body.result === "PASS" && depositFen > 0) {
    const result = await requestRefund({
      orderId: input.orderId,
      reasonCode: "INSPECTION_PASSED",
      requestedBy: input.ownerId,
      items: [{ componentType: "DEPOSIT", amountFen: depositFen }],
      purpose: "inspection-passed",
    });
    refundTotal = result.refund.totalFen;
  }

  await withTransaction(async (client) => {
    await writeOrderEvent(client, {
      orderId: input.orderId,
      eventKey: `order-inspected:${input.orderId}:${input.body.result}`,
      fromState: "INSPECTING",
      toState: "CLEANING",
      eventType: input.body.result === "PASS" ? "INSPECTION_PASSED" : "INSPECTION_CLAIMED",
      actorType: "USER",
      actorId: input.ownerId,
      reason: input.body.claim?.type,
    });
    await notify(client, {
      userId: prepared.order.borrower_id,
      eventKey: `order-inspected:${input.orderId}`,
      title: input.body.result === "PASS" ? "验收通过，押金退款处理中" : "衣主提出了问题主张",
      body:
        input.body.result === "PASS"
          ? `押金 ¥${(depositFen / 100).toFixed(2)} 已提交退款，到账前显示处理中；清洗费按实际凭证结算。`
          : "对方提交了照片与说明，争议会在 14 天内处理；处理期间相关押金会保留。",
      targetPath: "/me/borrowing",
    });
    await client.query(`UPDATE scheduled_jobs SET state='DONE' WHERE job_key=$1`, [`inspection-deadline:${input.orderId}`]);
    await writeAudit(
      {
        actorId: input.ownerId,
        actorType: "USER",
        action: input.body.result === "PASS" ? "ORDER_INSPECTION_PASSED" : "ORDER_INSPECTION_CLAIMED",
        resourceType: "order",
        resourceId: input.orderId,
        requestId: input.requestId,
      },
      client,
    );
  });

  if (input.body.result === "CLAIM") {
    // 争议记录与押金保留统一走 dispute 服务：同一口径计算上限、退还争议外押金（T-12）。
    await openDispute({
      orderId: input.orderId,
      actorId: input.ownerId,
      body: {
        type: input.body.claim!.type,
        requestedFen: input.body.claim!.requestedFen,
        description: input.body.claim!.description,
        evidenceAssetIds: input.body.claim!.evidenceAssetIds,
        quoteAssetIds: input.body.claim!.quoteAssetIds ?? [],
        accessoriesClaimed: [],
      },
      now,
      requestId: input.requestId,
    });
  }

  return { state: "CLEANING", depositRefundFen: refundTotal };
}

/** 超时验收：可信收回满 48h 且无完整索赔 → 自动通过并发起押金退款（AC-074）。 */
export async function runInspectionTimeouts(now: Date = new Date()): Promise<number> {
  let processed = 0;
  const rows = await query<{ order_id: string; deadline_at: Date }>(
    `SELECT i.order_id, i.deadline_at FROM inspections i
     JOIN orders o ON o.id=i.order_id
     WHERE i.state='PENDING' AND o.state='INSPECTING' AND i.deadline_at <= $1
     ORDER BY i.deadline_at LIMIT 50`,
    [now],
  );
  for (const row of rows.rows) {
    const handled = await withTransaction(async (client) => {
      const inspection = await client.query<{ id: string; state: string }>(
        `SELECT id, state FROM inspections WHERE order_id=$1 FOR UPDATE`,
        [row.order_id],
      );
      if (inspection.rows[0]?.state !== "PENDING") return null;
      const order = await client.query<OrderLockRow>(`SELECT ${ORDER_LOCK_COLUMNS} FROM orders WHERE id=$1 FOR UPDATE`, [
        row.order_id,
      ]);
      if (order.rows[0]?.state !== "INSPECTING") return null;
      await client.query(`UPDATE inspections SET state='TIMED_OUT', inspected_at=$2 WHERE id=$1`, [
        inspection.rows[0]!.id,
        now.toISOString(),
      ]);
      await client.query(`UPDATE orders SET state='CLEANING', version=version+1 WHERE id=$1`, [row.order_id]);
      await writeOrderEvent(client, {
        orderId: row.order_id,
        eventKey: `order-inspection-timeout:${row.order_id}`,
        fromState: "INSPECTING",
        toState: "CLEANING",
        eventType: "INSPECTION_TIMED_OUT",
        actorType: "SYSTEM",
        reason: "NO_CLAIM_BEFORE_DEADLINE",
      });
      await client.query(
        `INSERT INTO scheduled_jobs (job_key, job_type, resource_id, due_at, payload)
         VALUES ($1,'INSPECTION_TIMEOUT_REFUND',$2,now(),$3) ON CONFLICT (job_key) DO NOTHING`,
        [`inspection-timeout-refund:${row.order_id}`, row.order_id, JSON.stringify({ orderId: row.order_id })],
      );
      await notify(client, {
        userId: order.rows[0]!.borrower_id,
        eventKey: `order-inspection-timeout:${row.order_id}`,
        title: "验收已超时，押金按规则退回",
        body: "衣主在 48 小时内没有提出完整主张，系统已按规则发起押金退款；到账前显示处理中。",
        targetPath: "/me/borrowing",
      });
      await writeAudit({
        actorId: null,
        actorType: "SYSTEM",
        action: "ORDER_INSPECTION_TIMED_OUT",
        resourceType: "order",
        resourceId: row.order_id,
      });
      return order.rows[0]!;
    });
    if (!handled) continue;
    processed += 1;
    const depositFen = Number(handled.quote_snapshot_json.depositFen);
    if (depositFen > 0) {
      await requestRefund({
        orderId: row.order_id,
        reasonCode: "INSPECTION_TIMED_OUT",
        items: [{ componentType: "DEPOSIT", amountFen: depositFen }],
        purpose: "inspection-timeout",
      }).catch(() => null);
    }
  }
  return processed;
}

/* ------------------------------ 清洗与完成 ------------------------------ */

export async function submitCleaningRecord(input: {
  orderId: string;
  ownerId: string;
  body: {
    expectedVersion: number;
    merchantName: string;
    serviceDate: string;
    actualFen: number;
    invoiceAssetIds: string[];
    note?: string;
  };
  now?: Date;
}) {
  return withTransaction(async (client) => {
    const order = await lockOrder(client, input.orderId);
    if (order.owner_id !== input.ownerId) throw new AppError("RESOURCE_NOT_FOUND");
    assertVersion(order, input.body.expectedVersion);
    if (order.state !== "CLEANING") throw new AppError("ORDER_STATE_CONFLICT", { message: "当前订单不在清洗阶段。" });
    await assertAssets(client, input.ownerId, input.body.invoiceAssetIds, "CLEANING");
    if (input.body.actualFen > Number(order.quote_snapshot_json.cleaningCapFen)) {
      throw new AppError("VALIDATION_FAILED", {
        fieldErrors: { actualFen: `实际清洗费不能超过上限 ¥${(Number(order.quote_snapshot_json.cleaningCapFen) / 100).toFixed(2)}；超出部分由衣主承担。` },
      });
    }
    const count = await client.query<{ n: string }>(`SELECT count(*)::text AS n FROM cleaning_records WHERE order_id=$1`, [
      order.id,
    ]);
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO cleaning_records
        (order_id, submitted_by, merchant_name, service_date, actual_fen, invoice_asset_ids, submission_no, state, note)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'PENDING',$8) RETURNING id`,
      [
        order.id,
        input.ownerId,
        input.body.merchantName,
        input.body.serviceDate,
        input.body.actualFen,
        input.body.invoiceAssetIds,
        Number(count.rows[0]!.n) + 1,
        input.body.note ?? null,
      ],
    );
    await client.query(`UPDATE orders SET version=version+1 WHERE id=$1`, [order.id]);
    await client.query(
      `INSERT INTO operational_cases (type, resource_type, resource_id, priority, due_at)
       VALUES ('CLEANING_REVIEW','cleaning_record',$1,50,$2)`,
      [inserted.rows[0]!.id, addHours(input.now ?? new Date(), 72).toISOString()],
    );
    await writeOrderEvent(client, {
      orderId: order.id,
      eventKey: `order-cleaning-submitted:${order.id}:${count.rows[0]!.n}`,
      fromState: "CLEANING",
      toState: "CLEANING",
      eventType: "CLEANING_RECORD_SUBMITTED",
      actorType: "USER",
      actorId: input.ownerId,
      reason: String(input.body.actualFen),
    });
    return { cleaningRecordId: inserted.rows[0]!.id, state: "PENDING" };
  });
}

/**
 * 运营待审清洗凭证列表。审核员必须能按队列取到这些记录，
 * 否则凭证会被提交但永远没人处理（AC-079 要求运营审核）。
 */
export async function listPendingCleaningRecords(limit = 50) {
  const rows = await query<{
    id: string;
    order_id: string;
    order_no: string;
    merchant_name: string | null;
    service_date: string;
    actual_fen: string;
    state: string;
    note: string | null;
    created_at: Date;
    submission_no: number;
    cap_fen: string;
    submitted_by_nickname: string | null;
  }>(
    `SELECT c.id, c.order_id, o.order_no, c.merchant_name, c.service_date::text AS service_date,
            c.actual_fen, c.state, c.note, c.created_at, c.submission_no,
            o.quote_snapshot_json->>'cleaningCapFen' AS cap_fen,
            u.nickname AS submitted_by_nickname
     FROM cleaning_records c
     JOIN orders o ON o.id = c.order_id
     JOIN users u ON u.id = c.submitted_by
     WHERE c.state='PENDING'
     ORDER BY c.created_at
     LIMIT $1`,
    [limit],
  );
  return rows.rows.map((row) => ({
    id: row.id,
    orderId: row.order_id,
    orderNo: row.order_no,
    merchantName: row.merchant_name,
    serviceDate: row.service_date,
    actualFen: Number(row.actual_fen),
    capFen: Number(row.cap_fen),
    submissionNo: row.submission_no,
    note: row.note,
    submittedByNickname: row.submitted_by_nickname,
    waitingHours: Math.round((Date.now() - new Date(row.created_at).getTime()) / 3600_000),
    createdAt: new Date(row.created_at).toISOString(),
  }));
}

/**
 * 清洗审核通过：按实结算，差额退借用者（AC-076/077）。
 * approvedFen ≤ cap，超出部分由衣主承担，不向借用者追收。
 */
export async function approveCleaningRecord(input: {
  cleaningRecordId: string;
  reviewerId: string;
  approvedFen: number;
  now?: Date;
  requestId?: string;
}) {
  const now = input.now ?? new Date();
  const prepared = await withTransaction(async (client) => {
    const record = await client.query<{
      id: string;
      order_id: string;
      submitted_by: string;
      state: string;
      actual_fen: string;
      approved_fen: string | null;
    }>(`SELECT id, order_id, submitted_by, state, actual_fen, approved_fen FROM cleaning_records WHERE id=$1 FOR UPDATE`, [
      input.cleaningRecordId,
    ]);
    const row = record.rows[0];
    if (!row) throw new AppError("RESOURCE_NOT_FOUND");
    if (row.state !== "PENDING") throw new AppError("ORDER_STATE_CONFLICT", { message: "这条凭证已经处理过。" });
    const order = await lockOrder(client, row.order_id);
    if (row.submitted_by === input.reviewerId) {
      throw new AppError("FORBIDDEN", { message: "不能审核自己提交的清洗凭证。" });
    }
    const capFen = Number(order.quote_snapshot_json.cleaningCapFen);
    // 质量问题未决时暂停清洗款结算；已判定衣主责任时不得再把清洗费分给衣主（AC-083）。
    const quality = await client.query<{ quality_case_state: string | null; quality_case_resolution: string | null }>(
      `SELECT quality_case_state, quality_case_resolution FROM orders WHERE id=$1`,
      [order.id],
    );
    const qualityRow = quality.rows[0];
    if (qualityRow?.quality_case_state === "PENDING_REVIEW") {
      throw new AppError("ORDER_STATE_CONFLICT", {
        message: "质量问题还在核验中，清洗费暂不能结算给衣主；请先完成质量责任核验。",
      });
    }
    if (qualityRow?.quality_case_resolution === "OWNER_RESPONSIBLE") {
      throw new AppError("ORDER_STATE_CONFLICT", {
        message: "已判定衣主责任并免收清洗费，这条凭证不能再结算；凭证只作为洗护记录保留。",
      });
    }
    if (input.approvedFen < 0 || input.approvedFen > capFen) {
      throw new AppError("VALIDATION_FAILED", {
        fieldErrors: { approvedFen: `可批准金额不能超过上限 ¥${(capFen / 100).toFixed(2)}。` },
      });
    }
    await client.query(
      `UPDATE cleaning_records SET state='APPROVED', approved_fen=$2, reviewer_id=$3, reviewed_at=$4 WHERE id=$1`,
      [row.id, input.approvedFen, input.reviewerId, now.toISOString()],
    );
    return { order, recordId: row.id, capFen };
  });

  const capFen = Number(prepared.order.quote_snapshot_json.cleaningCapFen);
  const diffFen = capFen - input.approvedFen;
  let refund: { totalFen: number } | null = null;
  if (diffFen > 0) {
    const result = await requestRefund({
      orderId: prepared.order.id,
      reasonCode: "CLEANING_DIFFERENCE",
      requestedBy: input.reviewerId,
      items: [{ componentType: "CLEANING", amountFen: diffFen }],
      purpose: "cleaning-difference",
    });
    refund = { totalFen: result.refund.totalFen };
  }
  let settlement: { settlementId: string; state: string } | null = null;
  if (input.approvedFen > 0) {
    settlement = await settleCleaning({
      orderId: prepared.order.id,
      beneficiaryUserId: prepared.order.owner_id,
      amountFen: input.approvedFen,
      eligibility: { channelVerified: false, nameMatched: false, note: "生产渠道收款人认证未完成（G-03），先进入运营处理" },
      createdBy: input.reviewerId,
    });
  }
  await withTransaction(async (client) => {
    // 审核完成即收尾：关闭“清洗凭证”案件，避免运营重复处理。
    await client.query(
      `UPDATE operational_cases SET state='RESOLVED', resolution='CLEANING_REVIEWED', resolved_at=$2, updated_at=$2
       WHERE resource_type='cleaning_record' AND resource_id=$1 AND type='CLEANING_REVIEW' AND state IN ('OPEN','ASSIGNED')`,
      [prepared.recordId, now.toISOString()],
    );
    await writeOrderEvent(client, {
      orderId: prepared.order.id,
      eventKey: `cleaning-approved:${prepared.recordId}`,
      fromState: "CLEANING",
      toState: "CLEANING",
      eventType: "CLEANING_APPROVED",
      actorType: "STAFF",
      actorId: input.reviewerId,
      reason: `approved=${input.approvedFen};refund=${diffFen}`,
    });
    await writeAudit(
      {
        actorId: input.reviewerId,
        actorType: "STAFF",
        action: "CLEANING_APPROVED",
        resourceType: "cleaning_record",
        resourceId: prepared.recordId,
        requestId: input.requestId,
      },
      client,
    );
  });
  return { approvedFen: input.approvedFen, refundFen: diffFen, refund, settlement };
}

/**
 * 完成履约：清洗完成 + 卫生与结构安全检查通过 → COMPLETED + 礼服 READY + 释放占用。
 * 资金可能仍在处理中（AC-081）；不因此阻止履约完成。
 */
export async function markCleaningReady(input: {
  orderId: string;
  ownerId: string;
  expectedVersion: number;
  hygieneConfirmed: boolean;
  structureConfirmed: boolean;
  assetIds: string[];
  note?: string;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  return withTransaction(async (client) => {
    const order = await lockOrder(client, input.orderId);
    if (order.owner_id !== input.ownerId) throw new AppError("RESOURCE_NOT_FOUND");
    assertVersion(order, input.expectedVersion);
    if (order.state !== "CLEANING") throw new AppError("ORDER_STATE_CONFLICT", { message: "当前订单不在清洗阶段。" });
    if (!input.hygieneConfirmed || !input.structureConfirmed) {
      throw new AppError("VALIDATION_FAILED", {
        message: "卫生与结构检查都通过后才能恢复出借；有问题请走质量问题流程，不要直接标记可用。",
        fieldErrors: {
          ...(input.hygieneConfirmed ? {} : { hygieneConfirmed: "请确认已完成卫生检查。" }),
          ...(input.structureConfirmed ? {} : { structureConfirmed: "请确认没有影响再次出借的结构问题。" }),
        },
      });
    }
    await assertAssets(client, input.ownerId, input.assetIds, "HANDOVER");
    const openCleaning = await client.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM cleaning_records WHERE order_id=$1 AND state='PENDING'`,
      [order.id],
    );
    if (Number(openCleaning.rows[0]!.n) > 0) {
      throw new AppError("ORDER_STATE_CONFLICT", { message: "还有清洗凭证在等待审核，审核完成后再标记可用。" });
    }
    const openDispute = await client.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM disputes WHERE order_id=$1 AND state IN ('OPEN','NEGOTIATING')`,
      [order.id],
    );
    const completed = await client.query(
      `UPDATE orders SET state='COMPLETED', fulfilled_at=$2, version=version+1
       WHERE id=$1 AND state='CLEANING'`,
      [order.id, now.toISOString()],
    );
    if (!completed.rowCount) throw new AppError("ORDER_STATE_CONFLICT");
    await client.query(
      `UPDATE dresses SET physical_state='READY', version=version+1 WHERE id=$1 AND physical_state NOT IN ('RETIRED','QUARANTINED')`,
      [order.dress_id],
    );
    await client.query(`UPDATE reservations SET state='RELEASED', released_at=now() WHERE order_id=$1 AND state IN ('ACTIVE','CONFIRMED','HOLD')`, [
      order.id,
    ]);
    await writeOrderEvent(client, {
      orderId: order.id,
      eventKey: `order-completed:${order.id}`,
      fromState: "CLEANING",
      toState: "COMPLETED",
      eventType: "ORDER_COMPLETED",
      actorType: "USER",
      actorId: input.ownerId,
      reason: input.note,
    });
    await notify(client, {
      userId: order.borrower_id,
      eventKey: `order-completed:${order.id}`,
      title: "这次接力已完成",
      body: Number(openDispute.rows[0]!.n) > 0
        ? "礼服已完成归还与清洗；争议仍在处理，资金结果会单独通知。"
        : "礼服已完成归还与清洗。感谢你让它继续见证幸福。",
      targetPath: "/me/borrowing",
    });
    return { state: "COMPLETED", fundsClosed: false };
  });
}

/** 订单时间线：只暴露安全投影，不返回地址、照片原图路径或内部备注。 */
export async function getOrderTimeline(orderId: string, userId: string) {
  const order = await query<{ borrower_id: string; owner_id: string }>(`SELECT borrower_id, owner_id FROM orders WHERE id=$1`, [
    orderId,
  ]);
  const row = order.rows[0];
  if (!row || (row.borrower_id !== userId && row.owner_id !== userId)) throw new AppError("RESOURCE_NOT_FOUND");
  const events = await query<{
    event_type: string;
    from_state: string | null;
    to_state: string | null;
    occurred_at: Date;
    actor_type: string;
  }>(
    `SELECT event_type, from_state, to_state, occurred_at, actor_type FROM order_events WHERE order_id=$1 ORDER BY occurred_at, id`,
    [orderId],
  );
  const handovers = await query<{
    id: string;
    direction: string;
    mode: string;
    event_type: string;
    claimed_at: Date;
    counterpart_confirmed_at: Date | null;
    verified_at: Date | null;
    carrier_code: string | null;
    tracking_no: string | null;
    asset_count: number;
  }>(
    `SELECT id, direction, mode, event_type, claimed_at, counterpart_confirmed_at, verified_at, carrier_code, tracking_no,
            COALESCE(array_length(asset_ids,1),0) AS asset_count
     FROM handover_events WHERE order_id=$1 ORDER BY created_at`,
    [orderId],
  );
  return {
    events: events.rows.map((event) => ({
      eventType: event.event_type,
      fromState: event.from_state,
      toState: event.to_state,
      occurredAt: new Date(event.occurred_at).toISOString(),
      actorType: event.actor_type,
    })),
    handovers: handovers.rows.map((handover) => ({
      id: handover.id,
      direction: handover.direction,
      mode: handover.mode,
      eventType: handover.event_type,
      claimedAt: new Date(handover.claimed_at).toISOString(),
      counterpartConfirmedAt: handover.counterpart_confirmed_at
        ? new Date(handover.counterpart_confirmed_at).toISOString()
        : null,
      verifiedAt: handover.verified_at ? new Date(handover.verified_at).toISOString() : null,
      carrierCode: handover.carrier_code,
      trackingNo: handover.tracking_no,
      assetCount: Number(handover.asset_count),
    })),
  };
}

/**
 * 支付后按必要范围展示对方地址：借用者看到出借者寄件地址（衣主 city 摘要）；
 * 衣主看到收件地址。未支付时拒绝（AC-067）。
 */
export async function getOrderContact(orderId: string, userId: string) {
  const order = await query<{
    borrower_id: string;
    owner_id: string;
    state: string;
    delivery_snapshot_ciphertext: string | null;
    delivery_method: string | null;
  }>(
    `SELECT borrower_id, owner_id, state, delivery_snapshot_ciphertext,
            quote_snapshot_json->>'deliveryMethod' AS delivery_method
     FROM orders WHERE id=$1`,
    [orderId],
  );
  const row = order.rows[0];
  if (!row || (row.borrower_id !== userId && row.owner_id !== userId)) throw new AppError("RESOURCE_NOT_FOUND");
  if (["REQUESTED", "AWAITING_PAYMENT", "REJECTED", "EXPIRED"].includes(row.state)) {
    throw new AppError("PAYMENT_UNVERIFIED", { message: "付款确认前不披露交付地址。" });
  }
  const payload = row.delivery_snapshot_ciphertext ? JSON.parse(decryptAddress(row.delivery_snapshot_ciphertext)) : null;
  // 收件信息里 recipient/phone/detail 自身还是密文，需要再解一层。
  const recipient = payload?.recipient ? decryptAddress(payload.recipient) : null;
  const phone = payload?.phone ? decryptAddress(payload.phone) : null;
  const detail = payload?.detail ? decryptAddress(payload.detail) : null;
  await writeAudit({
    actorId: userId,
    actorType: "USER",
    action: "ORDER_CONTACT_VIEWED",
    resourceType: "order",
    resourceId: orderId,
    sensitiveAccess: true,
  });
  if (row.borrower_id === userId) {
    return {
      role: "BORROWER" as const,
      method: row.delivery_method,
      recipient: recipient,
      phoneMasked: phone ? `${phone.slice(0, 3)}****${phone.slice(-4)}` : null,
      detail: detail,
      note: "请勿在站外传播对方信息。",
    };
  }
  // 衣主必须知道寄往哪里；手机号仍只给脱敏形式，避免站外传播完整联系方式。
  return {
    role: "OWNER" as const,
    method: row.delivery_method,
    recipient: recipient,
    phoneMasked: phone ? `${phone.slice(0, 3)}****${phone.slice(-4)}` : null,
    detail: detail,
    meetupArea: payload?.meetupArea ?? null,
    note: payload?.meetupArea
      ? "同城交付的具体地点请与借用者约定；请勿在站外传播对方信息。"
      : "请按上面的收件信息寄出；请勿在站外传播对方信息。",
  };
}

/**
 * 清洗凭证退回补正：3 天内仍需补正；逾期按无凭证处理，清洗费全退（AC-078）。
 * 补正不重置审核期限，避免反复提交无限延后。
 */
export async function rejectCleaningRecord(input: {
  cleaningRecordId: string;
  reviewerId: string;
  note?: string;
  now?: Date;
  requestId?: string;
}): Promise<{ state: "CORRECTION_REQUIRED"; dueAt: string }> {
  const now = input.now ?? new Date();
  return withTransaction(async (client) => {
    const record = await client.query<{ id: string; order_id: string; submitted_by: string; state: string }>(
      `SELECT id, order_id, submitted_by, state FROM cleaning_records WHERE id=$1 FOR UPDATE`,
      [input.cleaningRecordId],
    );
    const row = record.rows[0];
    if (!row) throw new AppError("RESOURCE_NOT_FOUND");
    if (row.state !== "PENDING") throw new AppError("ORDER_STATE_CONFLICT", { message: "这条凭证已经处理过。" });
    if (row.submitted_by === input.reviewerId) throw new AppError("FORBIDDEN", { message: "不能审核自己提交的清洗凭证。" });
    const dueAt = addHours(now, DEFAULT_POLICY.cleaningCorrectionDays * 24);
    await client.query(
      `UPDATE cleaning_records SET state='REJECTED', reviewer_id=$2, reviewed_at=$3, correction_due_at=$4, note=COALESCE($5, note) WHERE id=$1`,
      [row.id, input.reviewerId, now.toISOString(), dueAt.toISOString(), input.note ?? null],
    );
    await writeOrderEvent(client, {
      orderId: row.order_id,
      eventKey: `cleaning-rejected:${row.id}`,
      fromState: "CLEANING",
      toState: "CLEANING",
      eventType: "CLEANING_RECORD_REJECTED",
      actorType: "STAFF",
      actorId: input.reviewerId,
      reason: input.note,
    });
    await notify(client, {
      userId: row.submitted_by,
      eventKey: `cleaning-rejected:${row.id}`,
      title: "清洗凭证需要补正",
      body: `请在 ${isoDate(dueAt)} 前补充有效凭证；逾期清洗费将按无凭证规则全额退回借用者。`,
      targetPath: "/me/lending",
    });
    await writeAudit(
      {
        actorId: input.reviewerId,
        actorType: "STAFF",
        action: "CLEANING_RECORD_REJECTED",
        resourceType: "cleaning_record",
        resourceId: row.id,
        requestId: input.requestId,
      },
      client,
    );
    return { state: "CORRECTION_REQUIRED", dueAt: dueAt.toISOString() };
  });
}

/**
 * 清洗凭证过期任务：超过补正期限仍没有可用凭证 → 清洗费全退借用者（AC-078）。
 * 实物仍需完成清洗与安全检查，不能因为退款而跳过。
 */
export async function expireCleaningCorrections(now: Date = new Date()): Promise<number> {
  const rows = await query<{ id: string; order_id: string; submitted_by: string }>(
    `SELECT c.id, c.order_id, c.submitted_by FROM cleaning_records c
     JOIN orders o ON o.id=c.order_id
     WHERE c.state='REJECTED' AND c.correction_due_at <= $1 AND o.state='CLEANING'
     LIMIT 50`,
    [now],
  );
  let count = 0;
  for (const row of rows.rows) {
    const done = await withTransaction(async (client) => {
      const locked = await client.query<{ state: string }>(
        `SELECT state FROM cleaning_records WHERE id=$1 FOR UPDATE`,
        [row.id],
      );
      if (locked.rows[0]?.state !== "REJECTED") return false;
      await client.query(`UPDATE cleaning_records SET state='EXPIRED' WHERE id=$1`, [row.id]);
      const order = await client.query<OrderLockRow>(`SELECT ${ORDER_LOCK_COLUMNS} FROM orders WHERE id=$1 FOR UPDATE`, [
        row.order_id,
      ]);
      if (!order.rowCount) return false;
      const capFen = Number(order.rows[0]!.quote_snapshot_json.cleaningCapFen);
      const hasOpen = await client.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM cleaning_records WHERE order_id=$1 AND state IN ('PENDING','REJECTED')`,
        [row.order_id],
      );
      if (Number(hasOpen.rows[0]!.n) > 0) return false;
      if (capFen > 0) {
        await client.query(
          `INSERT INTO scheduled_jobs (job_key, job_type, resource_id, due_at, payload)
           VALUES ($1,'CLEANING_NO_EVIDENCE_REFUND',$2,now(),$3) ON CONFLICT (job_key) DO NOTHING`,
          [`cleaning-no-evidence-refund:${row.order_id}`, row.order_id, JSON.stringify({ orderId: row.order_id, capFen })],
        );
      }
      await writeOrderEvent(client, {
        orderId: row.order_id,
        eventKey: `cleaning-expired:${row.id}`,
        fromState: "CLEANING",
        toState: "CLEANING",
        eventType: "CLEANING_EVIDENCE_EXPIRED",
        actorType: "SYSTEM",
        reason: "NO_VALID_EVIDENCE",
      });
      await notify(client, {
        userId: order.rows[0]!.borrower_id,
        eventKey: `cleaning-expired:${row.id}`,
        title: "清洗凭证未按时补正",
        body: "衣主未能在期限内提供有效凭证，清洗费将全额退回；礼服仍需完成清洗与安全检查。",
        targetPath: "/me/borrowing",
      });
      return true;
    });
    if (!done) continue;
    count += 1;
    const capFen = (
      await query<{ cap: string }>(`SELECT quote_snapshot_json->>'cleaningCapFen' AS cap FROM orders WHERE id=$1`, [row.order_id])
    ).rows[0]?.cap;
    const fen = Number(capFen ?? 0);
    if (fen > 0) {
      await requestRefund({
        orderId: row.order_id,
        reasonCode: "CLEANING_NO_EVIDENCE",
        items: [{ componentType: "CLEANING", amountFen: fen }],
        purpose: "cleaning-no-evidence",
      }).catch(() => null);
    }
  }
  return count;
}

/* ------------------------------ 客服核验交接（T-13） ------------------------------ */

/**
 * 客服基于独立证据核验交接（ENGINEERING 6.8）：
 * - RETURN：归还运输中，单方“已收回”声明待核验时，客服按承运签收记录推进到 INSPECTING；
 *   验收倒计时从**核验时间**起算，不剥夺质量异议权利。
 * - OUTBOUND：已发出待签收且借用者无法确认时，客服按签收证据推进到 IN_USE。
 * 核验是“追加”事件：新增一条带证据的核验记录，同时在被核验的声明上打 verified 标记，不覆盖历史。
 */
export async function verifyHandoverByStaff(input: {
  orderId: string;
  staffId: string;
  body: { direction: "OUTBOUND" | "RETURN"; evidenceIds: string[]; verifiedReceivedAt?: string; reason: string };
  now?: Date;
  requestId?: string;
}) {
  const now = input.now ?? new Date();
  return withTransaction(async (client) => {
    const order = await lockOrder(client, input.orderId);
    await assertAssets(client, input.staffId, input.body.evidenceIds, "HANDOVER");
    const verifiedAt = input.body.verifiedReceivedAt ? new Date(input.body.verifiedReceivedAt) : now;
    if (Number.isNaN(verifiedAt.getTime()) || verifiedAt.getTime() > now.getTime() + 5 * 60_000) {
      throw new AppError("VALIDATION_FAILED", { fieldErrors: { verifiedReceivedAt: "核验时间不能晚于当前时间。" } });
    }

    if (input.body.direction === "RETURN") {
      if (order.state === "INSPECTING" || order.state === "CLEANING") {
        throw new AppError("ORDER_STATE_CONFLICT", { message: "该订单已完成收回核验，进入验收或清洗阶段。" });
      }
      if (order.state !== "RETURNING") {
        throw new AppError("ORDER_STATE_CONFLICT", { message: "只有归还运输中的订单可以核验收回。" });
      }
      // 给尚待确认的声明打上核验标记（不覆盖历史，不冒充对方确认）。
      await client.query(
        `UPDATE handover_events SET verified_at=$2, verified_by=$3
         WHERE order_id=$1 AND direction='RETURN' AND counterpart_confirmed_at IS NULL AND verified_at IS NULL`,
        [order.id, verifiedAt.toISOString(), input.staffId],
      );
      const handoverId = await appendHandover(client, {
        orderId: order.id,
        direction: "RETURN",
        mode: "SHIPPING",
        actorId: input.staffId,
        eventType: "RETURN_RECEIVED_VERIFIED",
        assetIds: input.body.evidenceIds,
        note: input.body.reason,
        occurredAt: verifiedAt,
      });
      await client.query(`UPDATE handover_events SET verified_at=$2, verified_by=$3 WHERE id=$1`, [
        handoverId,
        verifiedAt.toISOString(),
        input.staffId,
      ]);
      const deadline = addHours(verifiedAt, DEFAULT_POLICY.inspectionHours);
      await client.query(
        `INSERT INTO inspections (order_id, return_received_at, deadline_at, state)
         VALUES ($1,$2,$3,'PENDING') ON CONFLICT (order_id) DO NOTHING`,
        [order.id, verifiedAt.toISOString(), deadline.toISOString()],
      );
      await client.query(`UPDATE orders SET state='INSPECTING', version=version+1 WHERE id=$1`, [order.id]);
      await client.query(
        `UPDATE dresses SET physical_state='CLEANING', version=version+1 WHERE id=$1 AND physical_state='IN_CIRCULATION'`,
        [order.dress_id],
      );
      await client.query(
        `INSERT INTO scheduled_jobs (job_key, job_type, resource_id, due_at, payload)
         VALUES ($1,'INSPECTION_DEADLINE',$2,$3,$4) ON CONFLICT (job_key) DO NOTHING`,
        [`inspection-deadline:${order.id}`, order.id, deadline.toISOString(), JSON.stringify({ orderId: order.id })],
      );
      await client.query(
        `UPDATE operational_cases SET state='RESOLVED', resolution='HANDOVER_VERIFIED', resolved_at=$2, updated_at=$2
         WHERE resource_type='order' AND resource_id=$1 AND type='RETURN_RECEIPT_UNVERIFIED' AND state IN ('OPEN','ASSIGNED')`,
        [order.id, now.toISOString()],
      );
      await writeOrderEvent(client, {
        orderId: order.id,
        eventKey: `order-return-verified:${order.id}`,
        fromState: "RETURNING",
        toState: "INSPECTING",
        eventType: "RETURN_HANDOVER_VERIFIED",
        actorType: "STAFF",
        actorId: input.staffId,
        reason: input.body.reason,
      });
      await notify(client, {
        userId: order.borrower_id,
        eventKey: `order-return-verified:${order.id}`,
        title: "运营已核验收回记录",
        body: `客服基于承运签收证据确认礼服已收回，验收倒计时开始；你的质量异议权利不受影响。`,
        targetPath: "/me/borrowing",
      });
      await notify(client, {
        userId: order.owner_id,
        eventKey: `order-return-verified-owner:${order.id}`,
        title: "客服已核验归还记录",
        body: `请在 ${isoDate(deadline)} 前完成验收；逾期系统会按规则处理押金。`,
        targetPath: "/me/lending",
      });
      await writeAudit(
        {
          actorId: input.staffId,
          actorType: "STAFF",
          action: "HANDOVER_VERIFIED",
          resourceType: "order",
          resourceId: order.id,
          reason: `RETURN:${input.body.reason}`,
          requestId: input.requestId,
        },
        client,
      );
      return { state: "INSPECTING", handoverEventId: handoverId, deadlineAt: deadline.toISOString() };
    }

    if (order.state === "IN_USE") {
      throw new AppError("ORDER_STATE_CONFLICT", { message: "该订单已完成签收核验，进入使用中。" });
    }
    if (order.state !== "OUTBOUND") {
      throw new AppError("ORDER_STATE_CONFLICT", { message: "只有已发出待签收的订单可以核验签收。" });
    }
    const pending = await client.query<{ id: string }>(
      `SELECT id FROM handover_events WHERE order_id=$1 AND direction='OUTBOUND' AND counterpart_confirmed_at IS NULL
       ORDER BY created_at DESC LIMIT 1`,
      [order.id],
    );
    if (!pending.rowCount) {
      throw new AppError("ORDER_STATE_CONFLICT", { message: "没有可核验的出库交接记录。" });
    }
    await client.query(`UPDATE handover_events SET verified_at=$2, verified_by=$3 WHERE id=$1`, [
      pending.rows[0]!.id,
      verifiedAt.toISOString(),
      input.staffId,
    ]);
    const handoverId = await appendHandover(client, {
      orderId: order.id,
      direction: "OUTBOUND",
      mode: "SHIPPING",
      actorId: input.staffId,
      eventType: "OUTBOUND_SIGNED_VERIFIED",
      assetIds: input.body.evidenceIds,
      note: input.body.reason,
      occurredAt: verifiedAt,
    });
    await client.query(`UPDATE handover_events SET verified_at=$2, verified_by=$3 WHERE id=$1`, [
      handoverId,
      verifiedAt.toISOString(),
      input.staffId,
    ]);
    await client.query(`UPDATE orders SET state='IN_USE', version=version+1 WHERE id=$1`, [order.id]);
    await writeOrderEvent(client, {
      orderId: order.id,
      eventKey: `order-outbound-verified:${order.id}`,
      fromState: "OUTBOUND",
      toState: "IN_USE",
      eventType: "OUTBOUND_HANDOVER_VERIFIED",
      actorType: "STAFF",
      actorId: input.staffId,
      reason: input.body.reason,
    });
    await notify(client, {
      userId: order.owner_id,
      eventKey: `order-outbound-verified-owner:${order.id}`,
      title: "客服已核验签收记录",
      body: "客服基于独立证据确认礼服已送达，订单进入使用中。",
      targetPath: "/me/lending",
    });
    await writeAudit(
      {
        actorId: input.staffId,
        actorType: "STAFF",
        action: "HANDOVER_VERIFIED",
        resourceType: "order",
        resourceId: order.id,
        reason: `OUTBOUND:${input.body.reason}`,
        requestId: input.requestId,
      },
      client,
    );
    return { state: "IN_USE", handoverEventId: handoverId, verifiedAt: verifiedAt.toISOString() };
  });
}

/**
 * 逾期未核验收回扫描：超过预计收回日 1 天且无双方确认/独立核验 → 高优待办。
 * 由任务轮询器调用（T-14）；此处保持幂等，避免重复建案。
 */
export async function runReturnVerificationDeadlines(now: Date = new Date()): Promise<number> {
  const cutoff = isoDate(new Date(now.getTime() - 86_400_000));
  const rows = await query<{ id: string; order_no: string }>(
    `SELECT o.id, o.order_no FROM orders o
     WHERE o.state='RETURNING' AND o.expected_return_at < $1::date
       AND NOT EXISTS (
         SELECT 1 FROM handover_events h WHERE h.order_id=o.id AND h.direction='RETURN'
           AND (h.counterpart_confirmed_at IS NOT NULL OR h.verified_at IS NOT NULL)
       )
       AND NOT EXISTS (
         SELECT 1 FROM operational_cases c WHERE c.resource_type='order' AND c.resource_id=o.id
           AND c.type='RETURN_RECEIPT_UNVERIFIED' AND c.state IN ('OPEN','ASSIGNED')
       )`,
    [cutoff],
  );
  for (const row of rows.rows) {
    await query(
      `INSERT INTO operational_cases (type, resource_type, resource_id, priority, due_at)
       VALUES ('RETURN_RECEIPT_UNVERIFIED','order',$1,10,$2)`,
      [row.id, addHours(now, 24).toISOString()],
    );
  }
  return rows.rows.length;
}
