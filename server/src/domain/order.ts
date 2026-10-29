import { PoolClient } from "pg";
import { AppError } from "../http/errors.ts";
import { isoDate } from "../util/time.ts";

/**
 * 订单状态机与共享工具（T-07 起）。
 *
 * 关键约束（BR-04 / AC-035…AC-043）：
 * - 提交申请不锁库存；只有所有者批准时才在事务内检查档期并建立保留。
 * - 冲突判断使用完整占用区间 [occupied_start, occupied_end_exclusive)。
 * - 同一礼服同一借用者只允许一笔活动订单；每人最多 3 笔待审申请。
 * - 审批前实时校验 review_expires_at：即使后台任务延迟，过期申请也不能批准。
 */

export const ACTIVE_ORDER_STATES = [
  "REQUESTED",
  "AWAITING_PAYMENT",
  "CONFIRMED",
  "OUTBOUND",
  "IN_USE",
  "RETURNING",
  "INSPECTING",
  "CLEANING",
] as const;

export const PAID_STATES = ["AWAITING_PAYMENT", "CONFIRMED", "OUTBOUND", "IN_USE", "RETURNING", "INSPECTING", "CLEANING"];

const ORDER_NO_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

/** 订单号：RY + yyMMdd + 6 位随机（去掉易混字符）。唯一性由数据库保底。 */
export function generateOrderNo(now: Date = new Date()): string {
  const date = isoDate(now).replace(/-/g, "").slice(2);
  let tail = "";
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  for (const byte of bytes) tail += ORDER_NO_ALPHABET[byte % ORDER_NO_ALPHABET.length];
  return `RY${date}${tail}`;
}

export async function writeOrderEvent(
  client: PoolClient,
  input: {
    orderId: string;
    eventKey: string;
    fromState: string | null;
    toState: string | null;
    eventType: string;
    actorType: "USER" | "STAFF" | "SYSTEM" | "PROVIDER";
    actorId?: string | null;
    reason?: string | null;
    data?: Record<string, unknown>;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO order_events (order_id, event_key, from_state, to_state, event_type, actor_type, actor_id, reason, data_redacted)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (event_key) DO NOTHING`,
    [
      input.orderId,
      input.eventKey,
      input.fromState,
      input.toState,
      input.eventType,
      input.actorType,
      input.actorId ?? null,
      input.reason ?? null,
      JSON.stringify(input.data ?? {}),
    ],
  );
}

/**
 * 档期冲突检查：占用区间与有效保留/私有封锁是否重叠。
 * 调用方必须已经锁住对应礼服行（FOR UPDATE），否则并发批准会产生竞态。
 */
export async function findScheduleConflict(
  client: PoolClient,
  input: { dressId: string; occupiedStart: string; occupiedEndExclusive: string; excludeOrderId?: string },
): Promise<"RESERVATION" | "BLOCK" | null> {
  const reservation = await client.query(
    `SELECT 1 FROM reservations
     WHERE dress_id=$1 AND state IN ('HOLD','CONFIRMED','ACTIVE','RELEASE_PENDING')
       AND ($4::uuid IS NULL OR order_id <> $4::uuid)
       AND daterange(start_date, end_date_exclusive, '[)') && daterange($2::date, $3::date, '[)')
     LIMIT 1`,
    [input.dressId, input.occupiedStart, input.occupiedEndExclusive, input.excludeOrderId ?? null],
  );
  if (reservation.rowCount) return "RESERVATION";
  const block = await client.query(
    `SELECT 1 FROM dress_blocks
     WHERE dress_id=$1 AND daterange(start_date, end_date_exclusive, '[)') && daterange($2::date, $3::date, '[)')
     LIMIT 1`,
    [input.dressId, input.occupiedStart, input.occupiedEndExclusive],
  );
  if (block.rowCount) return "BLOCK";
  return null;
}
