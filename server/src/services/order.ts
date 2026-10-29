import { createHash } from "node:crypto";
import { query, withTransaction } from "../db/client.ts";
import { AppError } from "../http/errors.ts";
import { computePlan, validatePlanWindow } from "../domain/plan.ts";
import { ACTIVE_ORDER_STATES, PAID_STATES, findScheduleConflict, generateOrderNo, writeOrderEvent } from "../domain/order.ts";
import type { CreateOrderInput } from "../domain/orderInput.ts";
import { writeAudit } from "./audit.ts";
import { notify } from "./notify.ts";
import { decryptAddress, encryptAddress } from "../crypto/pii.ts";
import { currentConsentVersions } from "./account.ts";
import { getOperationsStatus } from "./operations.ts";
import { addHours, isoDate } from "../util/time.ts";
import { DEFAULT_POLICY } from "../../../shared/protocol.ts";
import { cityNameOf } from "../../../shared/cities.ts";

/**
 * 申请与库存（T-07）。
 *
 * 不变量：
 * 1. 提交申请不锁库存；批准在同一事务内锁礼服行 + 检查完整占用区间 + 写保留。
 * 2. 只有所有者能批准/拒绝；借用者不能自批；无论 UI 如何，服务端重复校验。
 * 3. 批准前实时校验 48 小时处理截止，不依赖后台任务是否跑过（AC-040）。
 * 4. 同一礼服同一借用者只能有 1 笔活动订单；每人最多 3 笔待审申请（AC-035/039）。
 * 5. 已支付订单占用的使用期与新申请重叠时，直接拒绝新申请（AC-041）。
 * 6. 订单号/日期公式/金额快照创建后不可变。
 */

const ORDER_COLUMNS = `
  o.id, o.order_no, o.borrower_id, o.owner_id, o.dress_id, o.dress_revision_id, o.state, o.version,
  o.requested_at, o.review_expires_at, o.hold_expires_at,
  o.use_start::text AS use_start, o.use_end::text AS use_end,
  o.occupied_start::text AS occupied_start, o.occupied_end_exclusive::text AS occupied_end_exclusive,
  o.dispatch_by::text AS dispatch_by, o.receive_by::text AS receive_by,
  o.return_ship_by::text AS return_ship_by, o.expected_return_at::text AS expected_return_at,
  o.quote_snapshot_json, o.dress_snapshot_json, o.policy_snapshot_json,
  o.application_text_ciphertext, o.cancellation_reason, o.fulfilled_at, o.financially_closed_at
`;

/** INSERT ... RETURNING 只能用不带表别名的列名；业务日期统一转文本，避免时区偏移。 */
const ORDER_COLUMNS_BARE = `
  id, order_no, borrower_id, owner_id, dress_id, dress_revision_id, state, version,
  requested_at, review_expires_at, hold_expires_at,
  use_start::text AS use_start, use_end::text AS use_end,
  occupied_start::text AS occupied_start, occupied_end_exclusive::text AS occupied_end_exclusive,
  dispatch_by::text AS dispatch_by, receive_by::text AS receive_by,
  return_ship_by::text AS return_ship_by, expected_return_at::text AS expected_return_at,
  quote_snapshot_json, dress_snapshot_json, policy_snapshot_json,
  application_text_ciphertext, cancellation_reason, fulfilled_at, financially_closed_at
`;

interface OrderRow {
  id: string;
  order_no: string;
  borrower_id: string;
  owner_id: string;
  dress_id: string;
  dress_revision_id: string;
  state: string;
  version: string;
  requested_at: Date;
  review_expires_at: Date;
  hold_expires_at: Date | null;
  use_start: string;
  use_end: string;
  occupied_start: string;
  occupied_end_exclusive: string;
  dispatch_by: string;
  receive_by: string;
  return_ship_by: string;
  expected_return_at: string;
  quote_snapshot_json: {
    cleaningCapFen: number;
    depositFen: number;
    totalFen: number;
    currency: string;
    agreedValueFen: number;
    deliveryMethod: string;
    policyVersion: string;
    computedAt: string;
  };
  dress_snapshot_json: Record<string, unknown>;
  policy_snapshot_json: Record<string, unknown>;
  application_text_ciphertext: string | null;
  cancellation_reason: string | null;
  fulfilled_at: Date | null;
  financially_closed_at: Date | null;
}

function hashRequest(body: unknown): string {
  return createHash("sha256").update(JSON.stringify(body)).digest("hex");
}

export function requestHashOf(body: unknown): string {
  return hashRequest(body);
}

export interface OrderView {
  id: string;
  orderNo: string;
  state: string;
  version: number;
  role: "BORROWER" | "OWNER";
  dress: { id: string; revisionId: string; title: string; coverUrl: string | null; cityName: string | null };
  useStart: string;
  useEnd: string;
  schedule: {
    dispatchBy: string;
    receiveBy: string;
    returnShipBy: string;
    expectedReturnAt: string;
    occupiedStart: string;
    occupiedEndExclusive: string;
  };
  amounts: { cleaningCapFen: number; depositFen: number; totalFen: number; currency: string };
  /** 下单时的规则版本快照；零元确认等需要再次同意的动作要回传它。 */
  policyVersion: string;
  deliveryMethod: string;
  applicationText: string | null;
  reviewExpiresAt: string;
  holdExpiresAt: string | null;
  nextAction: string;
  createdAt: string;
}

function nextActionFor(state: string, role: "BORROWER" | "OWNER"): string {
  const table: Record<string, [string, string]> = {
    REQUESTED: ["等待衣主处理（48 小时内）", "请在 48 小时内处理这份申请"],
    AWAITING_PAYMENT: ["等待你支付", "等待借用者支付"],
    CONFIRMED: ["等待衣主发出", "请按时发出礼服"],
    OUTBOUND: ["等待签收", "等待借用者确认收到"],
    IN_USE: ["使用中，按约定归还", "使用中"],
    RETURNING: ["归还运输中", "等待收回"],
    INSPECTING: ["等待衣主验收", "请在 48 小时内完成验收"],
    CLEANING: ["清洗与结算中", "请上传清洗凭证"],
    COMPLETED: ["已完成", "已完成"],
    REJECTED: ["申请被拒绝", "已拒绝"],
    CANCELLED: ["已取消", "已取消"],
    EXPIRED: ["申请已过期", "申请已过期（未处理）"],
  };
  return (table[state] ?? ["—", "—"])[role === "BORROWER" ? 0 : 1];
}

export function toOrderView(row: OrderRow, viewerRole: "BORROWER" | "OWNER", applicationText: string | null): OrderView {
  const snapshot = row.dress_snapshot_json as {
    title?: string;
    coverAssetId?: string | null;
    cityCode?: string | null;
  };
  return {
    id: row.id,
    orderNo: row.order_no,
    state: row.state,
    version: Number(row.version),
    role: viewerRole,
    dress: {
      id: row.dress_id,
      revisionId: row.dress_revision_id,
      title: snapshot.title ?? "嫁衣",
      coverUrl: snapshot.coverAssetId ? `/api/v1/uploads/${snapshot.coverAssetId}/file` : null,
      cityName: cityNameOf(snapshot.cityCode ?? null),
    },
    useStart: row.use_start,
    useEnd: row.use_end,
    schedule: {
      dispatchBy: row.dispatch_by,
      receiveBy: row.receive_by,
      returnShipBy: row.return_ship_by,
      expectedReturnAt: row.expected_return_at,
      occupiedStart: row.occupied_start,
      occupiedEndExclusive: row.occupied_end_exclusive,
    },
    amounts: {
      cleaningCapFen: row.quote_snapshot_json.cleaningCapFen,
      depositFen: row.quote_snapshot_json.depositFen,
      totalFen: row.quote_snapshot_json.totalFen,
      currency: row.quote_snapshot_json.currency ?? "CNY",
    },
    policyVersion: row.quote_snapshot_json.policyVersion,
    deliveryMethod: row.quote_snapshot_json.deliveryMethod,
    applicationText,
    reviewExpiresAt: new Date(row.review_expires_at).toISOString(),
    holdExpiresAt: row.hold_expires_at ? new Date(row.hold_expires_at).toISOString() : null,
    nextAction: nextActionFor(row.state, viewerRole),
    createdAt: new Date(row.requested_at).toISOString(),
  };
}

/** 创建申请。不锁库存；重复使用同一幂等键返回首次结果。 */
export async function createOrder(input: {
  borrowerId: string;
  idempotencyKey: string;
  body: CreateOrderInput;
  requestHash: string;
  requestId?: string;
  now?: Date;
}): Promise<{ order: OrderView; idempotentReplay: boolean }> {
  const now = input.now ?? new Date();
  const today = isoDate(now);
  const body = input.body;

  // 运营开关（AC-104）：暂停新申请只拦截“新申请”，不拦截存量支付确认/归还/退款。
  const operations = await getOperationsStatus(now);
  if (operations.pauseNewRequests) {
    throw new AppError("OPERATIONS_PAUSED", {
      message: `平台暂停受理新的借用申请：${operations.reason ?? "运营调整中"}。已确认订单的支付、归还与退款不受影响。`,
    });
  }

  const window = validatePlanWindow({ useStart: body.useStart, useEnd: body.useEnd, today });
  if (!window.ok) throw new AppError("VALIDATION_FAILED", { fieldErrors: window.errors });
  const plan = computePlan({ useStart: body.useStart, useEnd: body.useEnd });

  return withTransaction(async (client) => {
    // 先按“借用者 + 幂等键”在事务内占位，避免并发重复创建。
    const insertedKey = await client.query<{ id: string }>(
      `INSERT INTO idempotency_records (actor_scope, method, route, key, request_hash, status, expires_at)
       VALUES ($1,'POST','/orders',$2,$3,'IN_PROGRESS', now() + interval '7 days')
       ON CONFLICT (actor_scope, method, route, key) DO NOTHING
       RETURNING id`,
      [input.borrowerId, input.idempotencyKey, input.requestHash],
    );
    if (insertedKey.rowCount === 0) {
      const existing = await client.query<{
        request_hash: string;
        status: string;
        response_safe_json: { orderId?: string } | null;
      }>(
        `SELECT request_hash, status, response_safe_json FROM idempotency_records
         WHERE actor_scope=$1 AND method='POST' AND route='/orders' AND key=$2`,
        [input.borrowerId, input.idempotencyKey],
      );
      const row = existing.rows[0];
      if (!row) throw new AppError("INTERNAL_ERROR");
      if (row.request_hash !== input.requestHash) throw new AppError("IDEMPOTENCY_KEY_REUSED");
      if (row.status !== "COMPLETED" || !row.response_safe_json?.orderId) {
        throw new AppError("ORDER_STATE_CONFLICT", { message: "同一请求正在处理中，请稍候刷新。" });
      }
      const replay = await client.query<OrderRow>(
        `SELECT ${ORDER_COLUMNS} FROM orders o WHERE o.id=$1`,
        [row.response_safe_json.orderId],
      );
      return {
        order: toOrderView(replay.rows[0]!, "BORROWER", decryptApplicationText(replay.rows[0]!)),
        idempotentReplay: true,
      };
    }

    // 锁礼服行，避免与“批准/封锁”并发时读到旧状态。
    const dress = await client.query<{
      owner_id: string;
      approved_revision_id: string | null;
      accepting_requests: boolean;
      physical_state: string;
      archived_at: Date | null;
    }>(
      `SELECT owner_id, approved_revision_id, accepting_requests, physical_state, archived_at
       FROM dresses WHERE id=$1 FOR UPDATE`,
      [body.dressId],
    );
    const dressRow = dress.rows[0];
    if (!dressRow) throw new AppError("RESOURCE_NOT_FOUND");
    if (dressRow.owner_id === input.borrowerId) throw new AppError("SELF_BORROW_NOT_ALLOWED");
    if (dressRow.archived_at) throw new AppError("ORDER_STATE_CONFLICT", { message: "这件嫁衣已下架，不能申请。" });
    if (!dressRow.accepting_requests) {
      throw new AppError("ORDER_STATE_CONFLICT", { message: "衣主暂时暂停了新的申请。" });
    }
    if (dressRow.physical_state !== "READY") {
      throw new AppError("ORDER_STATE_CONFLICT", { message: "礼服当前不在可出借状态。" });
    }
    if (!dressRow.approved_revision_id || dressRow.approved_revision_id !== body.revisionId) {
      throw new AppError("REVISION_CHANGED", { message: "礼服信息已更新，请刷新后重新确认。" });
    }

    const revision = await client.query<{
      title: string;
      photo_asset_ids: string[];
      city_code: string | null;
      cleaning_cap_fen: string | null;
      deposit_fen: string | null;
      agreed_value_fen: string | null;
      delivery_methods: string[];
      measurements_json: Record<string, unknown>;
      condition_json: Record<string, unknown>;
      accessories_json: unknown[];
      cleaning_instructions: string | null;
    }>(
      `SELECT title, photo_asset_ids, city_code, cleaning_cap_fen, deposit_fen, agreed_value_fen,
              delivery_methods, measurements_json, condition_json, accessories_json, cleaning_instructions
       FROM dress_revisions WHERE id=$1 AND review_state='APPROVED'`,
      [body.revisionId],
    );
    const rev = revision.rows[0];
    if (!rev) throw new AppError("REVISION_CHANGED", { message: "礼服信息已更新，请刷新后重新确认。" });
    if (!rev.delivery_methods.includes(body.deliveryMethod)) {
      throw new AppError("VALIDATION_FAILED", { fieldErrors: { deliveryMethod: "衣主没有开放这种交付方式。" } });
    }

    // 规则版本必须与当前一致，避免用过期规则提交。
    const versions = await currentConsentVersions();
    if (body.acceptedPolicyVersion !== (versions.BORROW_RULES ?? "v1-draft")) {
      throw new AppError("POLICY_CHANGED", { message: "借用规则已更新，请重新查看并确认。" });
    }

    // 已支付订单的重叠使用期不允许新申请（AC-041）。
    const paidOverlap = await client.query(
      `SELECT 1 FROM orders
       WHERE dress_id=$1 AND borrower_id=$2 AND state = ANY($3::text[])
         AND daterange(use_start, use_end, '[]') && daterange($4::date, $5::date, '[]')
       LIMIT 1`,
      [body.dressId, input.borrowerId, PAID_STATES, body.useStart, body.useEnd],
    );
    if (paidOverlap.rowCount) {
      throw new AppError("AVAILABILITY_CONFLICT", { message: "你在这件礼服上已有已支付的同档期订单。" });
    }

    // 同一礼服同一借用者只允许一笔活动订单（数据库部分唯一索引兜底）。
    const active = await client.query(
      `SELECT 1 FROM orders WHERE dress_id=$1 AND borrower_id=$2 AND state = ANY($3::text[]) LIMIT 1`,
      [body.dressId, input.borrowerId, ACTIVE_ORDER_STATES],
    );
    if (active.rowCount) {
      throw new AppError("ORDER_STATE_CONFLICT", { message: "你对这件礼服已有一笔进行中的申请或订单。" });
    }

    // 每人最多 3 笔待审申请（所有礼服合计）。
    const pending = await client.query<{ count: string }>(
      `SELECT count(*) FROM orders WHERE borrower_id=$1 AND state='REQUESTED'`,
      [input.borrowerId],
    );
    if (Number(pending.rows[0]!.count) >= DEFAULT_POLICY.maxPendingRequestsPerUser) {
      throw new AppError("ORDER_STATE_CONFLICT", {
        message: `最多同时保留 ${DEFAULT_POLICY.maxPendingRequestsPerUser} 笔待审申请，请等待衣主处理或撤回后再申请。`,
      });
    }

    // 交付信息：地址快照在付款确认前可改，但此时先加密保存当前选择。
    let deliveryCiphertext: string | null = null;
    if (body.deliveryMethod === "SHIPPING") {
      const address = await client.query<{
        recipient_ciphertext: string;
        phone_ciphertext: string;
        province_code: string;
        city_code: string;
        district_code: string;
        detail_ciphertext: string;
      }>(
        `SELECT recipient_ciphertext, phone_ciphertext, province_code, city_code, district_code, detail_ciphertext
         FROM addresses WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL`,
        [body.addressId, input.borrowerId],
      );
      const row = address.rows[0];
      if (!row) throw new AppError("VALIDATION_FAILED", { fieldErrors: { addressId: "请选择自己的收件地址。" } });
      deliveryCiphertext = encryptAddress(
        JSON.stringify({
          addressId: body.addressId,
          recipient: row.recipient_ciphertext,
          phone: row.phone_ciphertext,
          provinceCode: row.province_code,
          cityCode: row.city_code,
          districtCode: row.district_code,
          detail: row.detail_ciphertext,
        }),
      );
    } else if (body.meetupArea) {
      deliveryCiphertext = encryptAddress(JSON.stringify({ meetupArea: body.meetupArea }));
    }

    const cleaningCapFen = Number(rev.cleaning_cap_fen ?? 0);
    const depositFen = Number(rev.deposit_fen ?? 0);
    const agreedValueFen = Number(rev.agreed_value_fen ?? 0);
    const quote = {
      cleaningCapFen,
      depositFen,
      totalFen: cleaningCapFen + depositFen,
      currency: "CNY",
      agreedValueFen,
      deliveryMethod: body.deliveryMethod,
      policyVersion: body.acceptedPolicyVersion,
      computedAt: now.toISOString(),
    };
    const dressSnapshot = {
      title: rev.title,
      coverAssetId: rev.photo_asset_ids[0] ?? null,
      photoAssetIds: rev.photo_asset_ids,
      cityCode: rev.city_code,
      sizeLabels: undefined,
      measurements: rev.measurements_json,
      condition: rev.condition_json,
      accessories: rev.accessories_json,
      cleaningInstructions: rev.cleaning_instructions,
    };
    const policySnapshot = {
      ...DEFAULT_POLICY,
      policyVersion: body.acceptedPolicyVersion,
      capturedAt: now.toISOString(),
    };

    const reviewExpiresAt = addHours(now, DEFAULT_POLICY.requestReviewHours);
    let inserted: OrderRow | undefined;
    for (let attempt = 0; attempt < 3 && !inserted; attempt += 1) {
      try {
        const order = await client.query<OrderRow>(
          `INSERT INTO orders (
             order_no, borrower_id, owner_id, dress_id, dress_revision_id, state,
             review_expires_at, use_start, use_end, occupied_start, occupied_end_exclusive,
             dispatch_by, receive_by, return_ship_by, expected_return_at,
             quote_snapshot_json, dress_snapshot_json, policy_snapshot_json,
             delivery_snapshot_ciphertext, application_text_ciphertext, optional_measurements_ciphertext
           ) VALUES ($1,$2,$3,$4,$5,'REQUESTED',$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
           RETURNING ${ORDER_COLUMNS_BARE}`,
          [
            generateOrderNo(now),
            input.borrowerId,
            dressRow.owner_id,
            body.dressId,
            body.revisionId,
            reviewExpiresAt.toISOString(),
            body.useStart,
            body.useEnd,
            plan.occupiedStart,
            plan.occupiedEndExclusive,
            plan.dispatchBy,
            plan.receiveBy,
            plan.returnShipBy,
            plan.expectedReturnAt,
            JSON.stringify(quote),
            JSON.stringify(dressSnapshot),
            JSON.stringify(policySnapshot),
            deliveryCiphertext,
            encryptAddress(body.applicationText),
            body.measurements ? encryptAddress(JSON.stringify(body.measurements)) : null,
          ],
        );
        inserted = order.rows[0];
      } catch (error) {
        // 订单号冲突时重试；其他错误（含部分唯一索引）直接抛出。
        if ((error as { code?: string }).code === "23505" && String((error as { constraint?: string }).constraint ?? "").includes("order_no")) {
          continue;
        }
        if ((error as { code?: string }).code === "23505") {
          throw new AppError("ORDER_STATE_CONFLICT", { message: "你对这件礼服已有一笔进行中的申请或订单。" });
        }
        throw error;
      }
    }
    if (!inserted) throw new AppError("INTERNAL_ERROR", { message: "订单号生成冲突，请重试。" });

    await client.query(
      `INSERT INTO scheduled_jobs (job_key, job_type, resource_id, due_at, payload)
       VALUES ($1,'ORDER_REVIEW_EXPIRY',$2,$3,$4) ON CONFLICT (job_key) DO NOTHING`,
      [`order-review-expiry:${inserted.id}`, inserted.id, reviewExpiresAt.toISOString(), JSON.stringify({ orderId: inserted.id })],
    );
    await writeOrderEvent(client, {
      orderId: inserted.id,
      eventKey: `order-created:${inserted.id}`,
      fromState: null,
      toState: "REQUESTED",
      eventType: "ORDER_REQUESTED",
      actorType: "USER",
      actorId: input.borrowerId,
    });
    await notify(client, {
      userId: dressRow.owner_id,
      eventKey: `order-requested:${inserted.id}`,
      title: "有新的借用申请",
      body: "一笔借用申请正在等待你处理，请在 48 小时内通过或说明原因后拒绝。",
      targetPath: "/me/lending",
    });
    await writeAudit(
      {
        actorId: input.borrowerId,
        actorType: "USER",
        action: "ORDER_REQUESTED",
        resourceType: "order",
        resourceId: inserted.id,
        requestId: input.requestId,
      },
      client,
    );

    await client.query(
      `UPDATE idempotency_records SET status='COMPLETED', response_status=201, response_safe_json=$3
       WHERE actor_scope=$1 AND method='POST' AND route='/orders' AND key=$2`,
      [input.borrowerId, input.idempotencyKey, JSON.stringify({ orderId: inserted.id })],
    );

    return {
      order: toOrderView(inserted, "BORROWER", body.applicationText),
      idempotentReplay: false,
    };
  });
}

function decryptApplicationText(row: OrderRow): string | null {
  if (!row.application_text_ciphertext) return null;
  try {
    return decryptAddress(row.application_text_ciphertext);
  } catch {
    return null;
  }
}

/** 所有者批准：锁礼服 → 重新校验截止/状态/冲突 → 写保留 → AWAITING_PAYMENT。 */
export async function approveOrder(input: {
  orderId: string;
  ownerId: string;
  expectedVersion: number;
  now?: Date;
  requestId?: string;
}) {
  const now = input.now ?? new Date();
  return withTransaction(async (client) => {
    const ord = await client.query<OrderRow>(`SELECT ${ORDER_COLUMNS} FROM orders o WHERE o.id=$1`, [input.orderId]);
    const row = ord.rows[0];
    if (!row || row.owner_id !== input.ownerId) throw new AppError("RESOURCE_NOT_FOUND");

    // 锁礼服行：与创建申请/其他批准/封锁串行化（AC-036/037）。
    await client.query(`SELECT id FROM dresses WHERE id=$1 FOR UPDATE`, [row.dress_id]);

    const fresh = await client.query<OrderRow>(`SELECT ${ORDER_COLUMNS} FROM orders o WHERE o.id=$1 FOR UPDATE`, [
      input.orderId,
    ]);
    const order = fresh.rows[0]!;
    if (Number(order.version) !== input.expectedVersion) throw new AppError("VERSION_CONFLICT");
    if (order.state !== "REQUESTED") throw new AppError("ORDER_STATE_CONFLICT", { message: "该申请不在待处理状态。" });

    // 实时过期判断：即使 worker 没跑，超过截止也不能批准（AC-040）。
    // 注意：事务内抛出会回滚刚写入的 EXPIRED，因此先提交状态再抛错。
    if (new Date(order.review_expires_at).getTime() <= now.getTime()) {
      await client.query(`UPDATE orders SET state='EXPIRED', version=version+1 WHERE id=$1`, [order.id]);
      await writeOrderEvent(client, {
        orderId: order.id,
        eventKey: `order-expired:${order.id}:approve-attempt`,
        fromState: "REQUESTED",
        toState: "EXPIRED",
        eventType: "ORDER_EXPIRED",
        actorType: "SYSTEM",
        reason: "REVIEW_DEADLINE_PASSED",
      });
      return { expired: true as const };
    }

    const dress = await client.query<{ physical_state: string; archived_at: Date | null; accepting_requests: boolean }>(
      `SELECT physical_state, archived_at, accepting_requests FROM dresses WHERE id=$1`,
      [order.dress_id],
    );
    const dressRow = dress.rows[0]!;
    if (dressRow.archived_at) throw new AppError("ORDER_STATE_CONFLICT", { message: "礼服已归档。" });
    if (dressRow.physical_state !== "READY") {
      throw new AppError("ORDER_STATE_CONFLICT", { message: "礼服当前不在可出借状态，不能批准。" });
    }

    const conflict = await findScheduleConflict(client, {
      dressId: order.dress_id,
      occupiedStart: order.occupied_start,
      occupiedEndExclusive: order.occupied_end_exclusive,
    });
    if (conflict === "RESERVATION") {
      throw new AppError("AVAILABILITY_CONFLICT", {
        message: `完整占用区间 ${order.occupied_start} 至 ${order.occupied_end_exclusive} 已被其他订单保留。`,
      });
    }
    if (conflict === "BLOCK") {
      throw new AppError("AVAILABILITY_CONFLICT", { message: "衣主封锁了这段日期（含运输与清洗时间）。" });
    }

    const holdExpiresAt = addHours(now, DEFAULT_POLICY.paymentHoldHours);
    await client.query(
      `INSERT INTO reservations (dress_id, order_id, start_date, end_date_exclusive, state, expires_at)
       VALUES ($1,$2,$3,$4,'HOLD',$5)`,
      [order.dress_id, order.id, order.occupied_start, order.occupied_end_exclusive, holdExpiresAt.toISOString()],
    );
    await client.query(
      `UPDATE orders SET state='AWAITING_PAYMENT', hold_expires_at=$2, version=version+1 WHERE id=$1`,
      [order.id, holdExpiresAt.toISOString()],
    );
    await client.query(
      `INSERT INTO scheduled_jobs (job_key, job_type, resource_id, due_at, payload)
       VALUES ($1,'ORDER_PAYMENT_HOLD_EXPIRY',$2,$3,$4) ON CONFLICT (job_key) DO NOTHING`,
      [`order-hold-expiry:${order.id}`, order.id, holdExpiresAt.toISOString(), JSON.stringify({ orderId: order.id })],
    );
    await writeOrderEvent(client, {
      orderId: order.id,
      eventKey: `order-approved:${order.id}:${order.version}`,
      fromState: "REQUESTED",
      toState: "AWAITING_PAYMENT",
      eventType: "ORDER_APPROVED",
      actorType: "USER",
      actorId: input.ownerId,
    });
    await notify(client, {
      userId: order.borrower_id,
      eventKey: `order-approved:${order.id}`,
      title: "衣主已同意这次借用",
      body: `请在 ${isoDate(holdExpiresAt)} 前完成确认与支付，逾期档期会自动释放。`,
      targetPath: "/me/borrowing",
    });
    await writeAudit(
      {
        actorId: input.ownerId,
        actorType: "USER",
        action: "ORDER_APPROVED",
        resourceType: "order",
        resourceId: order.id,
        requestId: input.requestId,
      },
      client,
    );
    const updated = await client.query<OrderRow>(`SELECT ${ORDER_COLUMNS} FROM orders o WHERE o.id=$1`, [order.id]);
    return toOrderView(updated.rows[0]!, "OWNER", decryptApplicationText(updated.rows[0]!));
  }).then((result) => {
    if ("expired" in result) {
      throw new AppError("ORDER_STATE_CONFLICT", { message: "申请已超过 48 小时处理期限，不能再批准。" });
    }
    return result;
  });
}

export async function rejectOrder(input: {
  orderId: string;
  ownerId: string;
  expectedVersion: number;
  reason: string;
  now?: Date;
  requestId?: string;
}) {
  const now = input.now ?? new Date();
  return withTransaction(async (client) => {
    const ord = await client.query<OrderRow>(`SELECT ${ORDER_COLUMNS} FROM orders o WHERE o.id=$1 FOR UPDATE`, [
      input.orderId,
    ]);
    const order = ord.rows[0];
    if (!order || order.owner_id !== input.ownerId) throw new AppError("RESOURCE_NOT_FOUND");
    if (Number(order.version) !== input.expectedVersion) throw new AppError("VERSION_CONFLICT");
    if (order.state !== "REQUESTED") throw new AppError("ORDER_STATE_CONFLICT", { message: "该申请不在待处理状态。" });
    const expired = new Date(order.review_expires_at).getTime() <= now.getTime();
    await client.query(`UPDATE orders SET state=$2, cancellation_reason=$3, version=version+1 WHERE id=$1`, [
      order.id,
      expired ? "EXPIRED" : "REJECTED",
      input.reason,
    ]);
    await writeOrderEvent(client, {
      orderId: order.id,
      eventKey: `order-rejected:${order.id}:${order.version}`,
      fromState: "REQUESTED",
      toState: expired ? "EXPIRED" : "REJECTED",
      eventType: expired ? "ORDER_EXPIRED" : "ORDER_REJECTED",
      actorType: "USER",
      actorId: input.ownerId,
      reason: input.reason,
    });
    await notify(client, {
      userId: order.borrower_id,
      eventKey: `order-rejected:${order.id}`,
      title: expired ? "申请已超过处理期限" : "这次申请未被接受",
      body: expired ? "衣主没有在 48 小时内处理，档期没有被占用。" : `衣主说明：${input.reason}`,
      targetPath: "/me/borrowing",
    });
    await writeAudit(
      {
        actorId: input.ownerId,
        actorType: "USER",
        action: "ORDER_REJECTED",
        resourceType: "order",
        resourceId: order.id,
        reason: input.reason,
        requestId: input.requestId,
      },
      client,
    );
    return { state: expired ? "EXPIRED" : "REJECTED" };
  });
}

/** 参与者取消：待审直接终结；已批准未支付时释放保留；付款确认后进入运营处理。 */
export async function cancelOrder(input: {
  orderId: string;
  actorId: string;
  expectedVersion: number;
  reasonCode: string;
  note?: string;
  now?: Date;
  requestId?: string;
}) {
  return withTransaction(async (client) => {
    const ord = await client.query<OrderRow>(`SELECT ${ORDER_COLUMNS} FROM orders o WHERE o.id=$1`, [input.orderId]);
    const row = ord.rows[0];
    if (!row || (row.borrower_id !== input.actorId && row.owner_id !== input.actorId)) {
      throw new AppError("RESOURCE_NOT_FOUND");
    }
    await client.query(`SELECT id FROM dresses WHERE id=$1 FOR UPDATE`, [row.dress_id]);
    const fresh = await client.query<OrderRow>(`SELECT ${ORDER_COLUMNS} FROM orders o WHERE o.id=$1 FOR UPDATE`, [
      input.orderId,
    ]);
    const order = fresh.rows[0]!;
    if (Number(order.version) !== input.expectedVersion) throw new AppError("VERSION_CONFLICT");

    if (order.state === "REQUESTED") {
      await client.query(`UPDATE orders SET state='CANCELLED', cancellation_reason=$2, version=version+1 WHERE id=$1`, [
        order.id,
        input.reasonCode,
      ]);
      await writeOrderEvent(client, {
        orderId: order.id,
        eventKey: `order-cancelled:${order.id}:${order.version}`,
        fromState: "REQUESTED",
        toState: "CANCELLED",
        eventType: "ORDER_CANCELLED",
        actorType: "USER",
        actorId: input.actorId,
        reason: input.note ?? input.reasonCode,
      });
      return { state: "CANCELLED", cancellationPending: false };
    }

    if (order.state === "AWAITING_PAYMENT") {
      // 未支付：终结并释放保留，档期立即回到可用池。
      await client.query(`UPDATE orders SET state='CANCELLED', cancellation_reason=$2, version=version+1 WHERE id=$1`, [
        order.id,
        input.reasonCode,
      ]);
      await client.query(
        `UPDATE reservations SET state='RELEASED', released_at=now() WHERE order_id=$1 AND state='HOLD'`,
        [order.id],
      );
      await writeOrderEvent(client, {
        orderId: order.id,
        eventKey: `order-cancelled:${order.id}:${order.version}`,
        fromState: "AWAITING_PAYMENT",
        toState: "CANCELLED",
        eventType: "ORDER_CANCELLED",
        actorType: "USER",
        actorId: input.actorId,
        reason: input.note ?? input.reasonCode,
      });
      await notify(client, {
        userId: input.actorId === order.borrower_id ? order.owner_id : order.borrower_id,
        eventKey: `order-cancelled:${order.id}`,
        title: "一笔订单已取消",
        body: "档期已释放，可以继续处理其他申请。",
        targetPath: "/me/lending",
      });
      return { state: "CANCELLED", cancellationPending: false };
    }

    // 已确认/履约中：不能直接终结，进入运营处理（退款与实物安排由后续任务实现）。
    await client.query(
      `UPDATE orders SET cancellation_reason=$2, version=version+1 WHERE id=$1`,
      [order.id, input.note ?? input.reasonCode],
    );
    await writeOrderEvent(client, {
      orderId: order.id,
      eventKey: `order-cancel-requested:${order.id}:${order.version}`,
      fromState: order.state,
      toState: order.state,
      eventType: "ORDER_CANCELLATION_REQUESTED",
      actorType: "USER",
      actorId: input.actorId,
      reason: input.note ?? input.reasonCode,
    });
    await writeAudit(
      {
        actorId: input.actorId,
        actorType: "USER",
        action: "ORDER_CANCELLATION_REQUESTED",
        resourceType: "order",
        resourceId: order.id,
        reason: input.note ?? input.reasonCode,
        requestId: input.requestId,
      },
      client,
    );
    return { state: order.state, cancellationPending: true };
  });
}

/** 借用者修改交付信息：仅付款确认前允许。 */
export async function updateOrderDelivery(input: {
  orderId: string;
  borrowerId: string;
  expectedVersion: number;
  addressId?: string;
  meetupArea?: string;
}) {
  return withTransaction(async (client) => {
    const ord = await client.query<OrderRow>(`SELECT ${ORDER_COLUMNS} FROM orders o WHERE o.id=$1 FOR UPDATE`, [
      input.orderId,
    ]);
    const order = ord.rows[0];
    if (!order || order.borrower_id !== input.borrowerId) throw new AppError("RESOURCE_NOT_FOUND");
    if (Number(order.version) !== input.expectedVersion) throw new AppError("VERSION_CONFLICT");
    if (!["REQUESTED", "AWAITING_PAYMENT"].includes(order.state)) {
      throw new AppError("ORDER_STATE_CONFLICT", { message: "付款确认后不能直接修改交付信息，请联系运营处理。" });
    }
    const method = order.quote_snapshot_json.deliveryMethod;
    let ciphertext: string;
    if (method === "SHIPPING") {
      if (!input.addressId) throw new AppError("VALIDATION_FAILED", { fieldErrors: { addressId: "请选择收件地址。" } });
      const address = await client.query<{
        recipient_ciphertext: string;
        phone_ciphertext: string;
        province_code: string;
        city_code: string;
        district_code: string;
        detail_ciphertext: string;
      }>(
        `SELECT recipient_ciphertext, phone_ciphertext, province_code, city_code, district_code, detail_ciphertext
         FROM addresses WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL`,
        [input.addressId, input.borrowerId],
      );
      const row = address.rows[0];
      if (!row) throw new AppError("VALIDATION_FAILED", { fieldErrors: { addressId: "请选择自己的收件地址。" } });
      ciphertext = encryptAddress(
        JSON.stringify({
          addressId: input.addressId,
          recipient: row.recipient_ciphertext,
          phone: row.phone_ciphertext,
          provinceCode: row.province_code,
          cityCode: row.city_code,
          districtCode: row.district_code,
          detail: row.detail_ciphertext,
        }),
      );
    } else {
      if (!input.meetupArea) {
        throw new AppError("VALIDATION_FAILED", { fieldErrors: { meetupArea: "请填写同城交付的大致区域。" } });
      }
      ciphertext = encryptAddress(JSON.stringify({ meetupArea: input.meetupArea }));
    }
    await client.query(
      `UPDATE orders SET delivery_snapshot_ciphertext=$2, version=version+1 WHERE id=$1`,
      [order.id, ciphertext],
    );
    await writeOrderEvent(client, {
      orderId: order.id,
      eventKey: `order-delivery-updated:${order.id}:${order.version}`,
      fromState: order.state,
      toState: order.state,
      eventType: "ORDER_DELIVERY_UPDATED",
      actorType: "USER",
      actorId: input.borrowerId,
    });
    return { version: Number(order.version) + 1 };
  });
}

/* ------------------------------ 查询 ------------------------------ */

export async function listOrders(input: {
  userId: string;
  role: "borrower" | "owner";
  state?: string;
  cursor?: string;
  limit: number;
}) {
  const params: unknown[] = [input.role === "borrower" ? input.userId : input.userId];
  const where = [input.role === "borrower" ? `o.borrower_id=$1` : `o.owner_id=$1`];
  if (input.state) {
    params.push(input.state);
    where.push(`o.state=$${params.length}`);
  }
  if (input.cursor) {
    const decoded = decodeOrderCursor(input.cursor);
    params.push(decoded.requestedAt, decoded.id);
    where.push(
      `(o.requested_at < $${params.length - 1}::timestamptz OR (o.requested_at = $${params.length - 1}::timestamptz AND o.id < $${params.length}::uuid))`,
    );
  }
  params.push(input.limit + 1);
  const rows = await query<OrderRow>(
    `SELECT ${ORDER_COLUMNS} FROM orders o WHERE ${where.join(" AND ")}
     ORDER BY o.requested_at DESC, o.id DESC LIMIT $${params.length}`,
    params,
  );
  const hasMore = rows.rows.length > input.limit;
  const page = hasMore ? rows.rows.slice(0, input.limit) : rows.rows;
  const last = page[page.length - 1];
  return {
    items: page.map((row) => toOrderView(row, input.role === "borrower" ? "BORROWER" : "OWNER", decryptApplicationText(row))),
    nextCursor:
      hasMore && last
        ? Buffer.from(JSON.stringify({ requestedAt: new Date(last.requested_at).toISOString(), id: last.id })).toString(
            "base64url",
          )
        : null,
  };
}

function decodeOrderCursor(value: string): { requestedAt: string; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (typeof parsed?.requestedAt !== "string" || typeof parsed?.id !== "string") throw new Error("bad");
    return parsed;
  } catch {
    throw new AppError("VALIDATION_FAILED", { fieldErrors: { cursor: "分页标识无效。" } });
  }
}

export async function getOrderForParticipant(orderId: string, userId: string): Promise<OrderView> {
  const rows = await query<OrderRow>(`SELECT ${ORDER_COLUMNS} FROM orders o WHERE o.id=$1`, [orderId]);
  const row = rows.rows[0];
  if (!row || (row.borrower_id !== userId && row.owner_id !== userId)) throw new AppError("RESOURCE_NOT_FOUND");
  const role = row.borrower_id === userId ? "BORROWER" : "OWNER";
  return toOrderView(row, role, decryptApplicationText(row));
}

/** 借用者撤回：等价于本人取消待审申请。 */
export async function withdrawOrder(input: { orderId: string; borrowerId: string; expectedVersion: number }) {
  return cancelOrder({
    orderId: input.orderId,
    actorId: input.borrowerId,
    expectedVersion: input.expectedVersion,
    reasonCode: "NO_LONGER_NEEDED",
  });
}

/** 后台任务：把超过 48 小时仍未处理的申请置为 EXPIRED（幂等）。 */
export async function expireStaleRequests(now: Date = new Date()): Promise<number> {
  let expired = 0;
  while (true) {
    const batch = await query<{ id: string }>(
      `SELECT id FROM orders WHERE state='REQUESTED' AND review_expires_at <= $1 ORDER BY review_expires_at LIMIT 50`,
      [now],
    );
    if (!batch.rowCount) break;
    for (const row of batch.rows) {
      const changed = await withTransaction(async (client) => {
        const locked = await client.query<{ state: string; borrower_id: string }>(
          `SELECT state, borrower_id FROM orders WHERE id=$1 FOR UPDATE`,
          [row.id],
        );
        if (locked.rows[0]?.state !== "REQUESTED") return false;
        await client.query(`UPDATE orders SET state='EXPIRED', version=version+1 WHERE id=$1`, [row.id]);
        await writeOrderEvent(client, {
          orderId: row.id,
          eventKey: `order-expired:${row.id}`,
          fromState: "REQUESTED",
          toState: "EXPIRED",
          eventType: "ORDER_EXPIRED",
          actorType: "SYSTEM",
          reason: "REVIEW_DEADLINE_PASSED",
        });
        await notify(client, {
          userId: locked.rows[0]!.borrower_id,
          eventKey: `order-expired:${row.id}`,
          title: "申请已过期",
          body: "衣主没有在 48 小时内处理，这次申请没有占用档期。你可以重新申请其他日期。",
          targetPath: "/me/borrowing",
        });
        return true;
      });
      if (changed) expired += 1;
    }
  }
  return expired;
}

/** 演示/测试用：手机号脱敏信息（不返回完整号码）。 */
export { hashRequest };
