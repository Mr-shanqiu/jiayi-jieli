import { it, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { startHarness, type Harness } from "./harness.ts";
import { MockPaymentProvider, setPaymentProviderForTesting, type RefundInput } from "../src/providers/payment.ts";
import { claimDueJobs, processOutboxBatch, runWorkerTick } from "../src/workers/runner.ts";

/**
 * T-14 worker / outbox。
 *
 * 覆盖：AC-107（重启后任务租约可恢复、不依赖单进程内存）、AC-109（状态与 outbox 同事务，
 * worker 只做投递确认）、AC-060/108（退款重试同一业务号）、以及扫描型任务的落库效果。
 */
let h: Harness;
let pngBuffer: Buffer;

class TestPaymentProvider extends MockPaymentProvider {
  failNextRefund = false;
  async refund(input: RefundInput) {
    if (this.failNextRefund) {
      this.failNextRefund = false;
      return { state: "FAILED" as const, providerRefundId: null, errorCode: "MOCK_REFUND_FAILED", retryAfterMs: 60_000 };
    }
    return super.refund(input);
  }
}

let provider: TestPaymentProvider;
let reviewer: ReturnType<Harness["client"]>;
type Client = ReturnType<Harness["client"]>;
type Dress = { client: Client; csrf: string; id: string; revision: string };
type Borrower = { client: Client; csrf: string; phone: string; id: string };

const DRAFT = {
  category: "WEDDING_DRESS",
  cityCode: "330100",
  story: "婚礼过后，总觉得把它收进衣柜有些可惜。希望这片温柔的白，也能陪你走过人生中闪闪发光的一天。",
  sizeLabels: ["M"],
  measurements: { bustCm: 86, waistCm: 68, lengthCm: 150, heightMinCm: 158, heightMaxCm: 172, adjustable: true },
  condition: { purchaseYear: 2023, priorUseCount: 1, conditionLevel: "EXCELLENT", hasDefects: false },
  accessories: [{ key: "veil", name: "头纱", quantity: 1, condition: "完好" }],
  cleaningCapFen: 12800,
  depositFen: 20000,
  agreedValueFen: 100000,
  cleaningInstructions: "干洗，避免高温熨烫蕾丝部分。",
  deliveryMethods: ["SHIPPING", "SAME_CITY"],
};

async function upload(client: Client, csrf: string, purpose: "DRESS" | "HANDOVER", n = 3): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i += 1) {
    const res = await fetch(`${h.url}/api/v1/uploads?purpose=${purpose}`, {
      method: "POST",
      headers: {
        "content-type": "image/png",
        "x-csrf-token": csrf,
        cookie: [...client.cookieJar.entries()].map(([k, v]) => `${k}=${v}`).join("; "),
        "x-forwarded-for": `10.91.${i + 1}.${Math.floor(Math.random() * 200)}`,
      },
      body: pngBuffer,
    });
    const body = (await res.json()) as any;
    assert.equal(res.status, 201, JSON.stringify(body));
    ids.push(body.data.assetId);
  }
  return ids;
}

async function currentPolicy(client: Client): Promise<string> {
  const home = await client.get("/api/v1/home");
  return home.body.data.publicConfig.policyVersion as string;
}

async function publishDress(title: string): Promise<Dress> {
  const client = h.client();
  await client.login(h.phone(), title);
  await h.grantIdentity(title);
  const csrf = await client.me();
  const created = await client.post("/api/v1/dresses", {}, { csrf });
  const id = created.body.data.dressId as string;
  const photos = await upload(client, csrf, "DRESS", 4);
  const patched = await client.patch(
    `/api/v1/dresses/${id}/draft`,
    { expectedVersion: created.body.data.version, title, ...DRAFT, photoAssetIds: photos },
    { csrf },
  );
  assert.equal(patched.status, 200, JSON.stringify(patched.body).slice(0, 300));
  const submit = await client.post(
    `/api/v1/dresses/${id}/submit`,
    {
      expectedVersion: patched.body.data.version,
      policyVersion: "v1-draft",
      declarations: { ownsRightToLend: true, photoAuthorized: true, informationTrue: true, acceptsRules: true },
    },
    { csrf },
  );
  assert.equal(submit.status, 200, JSON.stringify(submit.body));
  const revision = (await h.sql(`SELECT id FROM dress_revisions WHERE dress_id=$1`, [id])).rows[0].id as string;
  const review = await reviewer.post(
    `/api/v1/admin/dress-revisions/${revision}/review`,
    { decision: "APPROVE" },
    { csrf: await reviewer.me() },
  );
  assert.equal(review.status, 200, JSON.stringify(review.body));
  const mine = await client.get("/api/v1/me/dresses");
  const version = mine.body.data.items.find((d: { id: string }) => d.id === id).version;
  const pub = await client.post(`/api/v1/dresses/${id}/publication`, { expectedVersion: version, acceptingRequests: true }, { csrf });
  assert.equal(pub.status, 200, JSON.stringify(pub.body));
  return { client, csrf, id, revision };
}

async function makeBorrower(nickname: string): Promise<Borrower> {
  const client = h.client();
  const phone = h.phone();
  const login = await client.login(phone, nickname);
  assert.equal(login.status, 200);
  const csrf = await client.me();
  return { client, csrf, phone, id: login.body.data.user.id };
}

async function getOrder(client: Client, orderId: string) {
  const res = await client.get(`/api/v1/orders/${orderId}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.data as { id: string; state: string; version: number; orderNo: string };
}

async function requestOrder(dress: Dress, borrower: Borrower) {
  const created = await borrower.client.post(
    "/api/v1/orders",
    {
      dressId: dress.id,
      revisionId: dress.revision,
      useStart: "2027-03-10",
      useEnd: "2027-03-11",
      deliveryMethod: "SAME_CITY",
      meetupArea: "杭州西湖文化广场地铁站 A 口",
      applicationText: "春天婚礼，想借这件缎面主纱在仪式上使用，会按约定日期归还并保持整洁。",
      acceptedPolicyVersion: await currentPolicy(borrower.client),
    },
    { csrf: borrower.csrf, headers: { "idempotency-key": randomUUID() } },
  );
  assert.equal(created.status, 201, JSON.stringify(created.body).slice(0, 300));
  return created.body.data.id as string;
}

async function approveOrder(dress: Dress, orderId: string) {
  const current = await getOrder(dress.client, orderId);
  const res = await dress.client.post(`/api/v1/orders/${orderId}/approve`, { expectedVersion: current.version }, { csrf: dress.csrf });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return getOrder(dress.client, orderId);
}

async function payOrder(borrower: Borrower, orderId: string) {
  const current = await getOrder(borrower.client, orderId);
  const intent = await borrower.client.post(
    `/api/v1/orders/${orderId}/payments`,
    { expectedVersion: current.version, clientType: "WEB", returnPath: "/me/borrowing" },
    { csrf: borrower.csrf },
  );
  assert.equal(intent.status, 201, JSON.stringify(intent.body));
  const pay = await borrower.client.post("/api/v1/payments/mock/pay", { orderId }, { csrf: borrower.csrf });
  assert.equal(pay.status, 200, JSON.stringify(pay.body));
  return getOrder(borrower.client, orderId);
}

before(async () => {
  h = await startHarness();
  pngBuffer = await sharp({ create: { width: 900, height: 1200, channels: 3, background: { r: 226, g: 222, b: 216 } } })
    .png()
    .toBuffer();
  provider = new TestPaymentProvider();
  setPaymentProviderForTesting(provider);
  const client = h.client();
  const login = await client.login(h.phone(), "任务审核员");
  const userId = login.body.data.user.id as string;
  await h.sql(`INSERT INTO staff_roles (user_id, role) VALUES ($1,'REVIEWER')`, [userId]);
  await h.sql(
    `INSERT INTO staff_mfa (user_id, encrypted_secret, verified_at) VALUES ($1,'test-secret', now())
     ON CONFLICT (user_id) DO UPDATE SET verified_at=now()`,
    [userId],
  );
  await h.assureStaff("任务审核员");
  reviewer = client;
});

after(async () => {
  await h.close();
});

it("worker 租约：到期任务被认领，租约内不重复，过期可被接管（AC-107）", async () => {
  const key = `test-lease:${randomUUID()}`;
  await h.sql(
    `INSERT INTO scheduled_jobs (job_key, job_type, due_at, payload)
     VALUES ($1,'ORDER_REVIEW_EXPIRY', now() - interval '1 minute', '{}')`,
    [key],
  );
  const now = new Date();
  const first = await claimDueJobs({ now, limit: 50 });
  assert.ok(first.some((job) => job.job_key === key), "到期任务应被认领");

  const second = await claimDueJobs({ now, limit: 50 });
  assert.ok(!second.some((job) => job.job_key === key), "租约有效期内不应重复认领");

  // 模拟进程重启后租约过期：同一任务应可被接管（attempts 递增）。
  await h.sql(`UPDATE scheduled_jobs SET lease_until = now() - interval '1 minute' WHERE job_key=$1`, [key]);
  const third = await claimDueJobs({ now, limit: 50 });
  const taken = third.find((job) => job.job_key === key);
  assert.ok(taken, "租约过期后应可接管");
  assert.equal(Number(taken!.attempts), 2, "接管后 attempts 应递增");
  await h.sql(`UPDATE scheduled_jobs SET state='DONE', lease_until=NULL WHERE job_key=$1`, [key]);
});

it("outbox：站内事件确认投递；未知类型重试后告警（AC-109）", async () => {
  const key = `test-outbox:${randomUUID()}`;
  await h.sql(`INSERT INTO outbox (event_key, event_type, payload) VALUES ($1,'NOTIFICATION_CREATED','{}')`, [key]);
  const unknownKey = `test-outbox-unknown:${randomUUID()}`;
  await h.sql(`INSERT INTO outbox (event_key, event_type, payload, attempts) VALUES ($1,'MYSTERY_EVENT','{}',4)`, [unknownKey]);
  // 回拨 available_at：避免宿主与容器毫秒级时钟偏差让新事件恰好错过本轮认领（与任务测试同法）。
  await h.sql(`UPDATE outbox SET available_at = now() - interval '1 minute' WHERE event_key = ANY($1::text[])`, [
    [key, unknownKey],
  ]);

  const result = await processOutboxBatch({ now: new Date() });
  assert.ok(result.processed >= 2);

  const delivered = await h.sql(`SELECT state FROM outbox WHERE event_key=$1`, [key]);
  assert.equal(delivered.rows[0].state, "DONE");

  const unknown = await h.sql(`SELECT id, state, last_error FROM outbox WHERE event_key=$1`, [unknownKey]);
  assert.equal(unknown.rows[0].state, "FAILED");
  assert.match(String(unknown.rows[0].last_error), /UNSUPPORTED_EVENT_TYPE/);
  const audit = await h.sql(
    `SELECT count(*)::int AS n FROM audit_logs WHERE action='WORKER_OUTBOX_FAILED' AND resource_id=$1`,
    [unknown.rows[0].id],
  );
  assert.ok(audit.rows[0].n >= 1, "应有告警审计");
});

it("订单审核 48 小时超时由 worker 落库：EXPIRED + 通知 + 任务关闭", async () => {
  const dress = await publishDress("任务礼服·审核超时（演示）");
  const borrower = await makeBorrower("超时借用者");
  const orderId = await requestOrder(dress, borrower);
  await h.sql(`UPDATE orders SET review_expires_at = now() - interval '1 minute' WHERE id=$1`, [orderId]);
  await h.sql(`UPDATE scheduled_jobs SET due_at = now() - interval '1 minute' WHERE job_key=$1`, [`order-review-expiry:${orderId}`]);

  await runWorkerTick({ now: new Date() });

  const order = await getOrder(borrower.client, orderId);
  assert.equal(order.state, "EXPIRED");
  const job = await h.sql(`SELECT state FROM scheduled_jobs WHERE job_key=$1`, [`order-review-expiry:${orderId}`]);
  assert.equal(job.rows[0].state, "DONE");
  const notice = await h.sql(`SELECT count(*)::int AS n FROM notifications WHERE user_id=$1 AND event_key=$2`, [
    borrower.id,
    `order-expired:${orderId}`,
  ]);
  assert.equal(notice.rows[0].n, 1, "借用者应收到过期通知");
});

it("支付保留超时由 worker 关闭订单并释放档期（配套 AC-054）", async () => {
  const dress = await publishDress("任务礼服·保留超时（演示）");
  const borrower = await makeBorrower("保留超时借用者");
  const orderId = await requestOrder(dress, borrower);
  await approveOrder(dress, orderId);
  await h.sql(`UPDATE orders SET hold_expires_at = now() - interval '1 minute' WHERE id=$1`, [orderId]);
  await h.sql(`UPDATE scheduled_jobs SET due_at = now() - interval '1 minute' WHERE job_key=$1`, [`order-hold-expiry:${orderId}`]);

  await runWorkerTick({ now: new Date() });

  const order = await getOrder(borrower.client, orderId);
  assert.equal(order.state, "CANCELLED");
  const row = await h.sql(`SELECT cancellation_reason FROM orders WHERE id=$1`, [orderId]);
  assert.equal(row.rows[0].cancellation_reason, "HOLD_EXPIRED");
  const reservation = await h.sql(`SELECT state FROM reservations WHERE order_id=$1`, [orderId]);
  assert.equal(reservation.rows[0].state, "RELEASED");
  const job = await h.sql(`SELECT state FROM scheduled_jobs WHERE job_key=$1`, [`order-hold-expiry:${orderId}`]);
  assert.equal(job.rows[0].state, "DONE");
});

it("退款失败由 worker 用同一业务号重试成功（AC-060/108）", async () => {
  const dress = await publishDress("任务礼服·退款重试（演示）");
  const borrower = await makeBorrower("退款重试借用者");
  const orderId = await requestOrder(dress, borrower);
  await approveOrder(dress, orderId);
  await payOrder(borrower, orderId);

  provider.failNextRefund = true;
  const current = await getOrder(borrower.client, orderId);
  const cancel = await borrower.client.post(
    `/api/v1/orders/${orderId}/cancel-confirmed`,
    { expectedVersion: current.version, reasonCode: "CHANGED_PLAN" },
    { csrf: borrower.csrf },
  );
  assert.equal(cancel.status, 200, JSON.stringify(cancel.body));

  const before = await h.sql(`SELECT id, state, merchant_refund_no FROM refunds WHERE order_id=$1 ORDER BY requested_at`, [orderId]);
  assert.ok(before.rows.some((row: any) => row.state === "FAILED"), `应有失败退款：${JSON.stringify(before.rows)}`);
  const failed = before.rows.find((row: any) => row.state === "FAILED");

  await runWorkerTick({ now: new Date() });

  const after = await h.sql(`SELECT state FROM refunds WHERE id=$1`, [failed.id]);
  assert.equal(after.rows[0].state, "SUCCEEDED", "同一业务号重试后应成功");
  const job = await h.sql(`SELECT state FROM scheduled_jobs WHERE job_key=$1`, [`refund-dispatch:${failed.id}`]);
  assert.equal(job.rows[0].state, "DONE");
  const cases = await h.sql(
    `SELECT count(*)::int AS n FROM operational_cases WHERE resource_type='refund' AND resource_id=$1 AND state IN ('OPEN','ASSIGNED')`,
    [failed.id],
  );
  assert.equal(cases.rows[0].n, 0, "成功后案件应自动收尾");
});

it("未知任务类型超过尝试上限：FAILED + WORKER_JOB_FAILED 审计", async () => {
  const key = `test-unknown:${randomUUID()}`;
  await h.sql(
    `INSERT INTO scheduled_jobs (job_key, job_type, due_at, payload)
     VALUES ($1,'MYSTERY_JOB', now() - interval '1 minute', '{}')`,
    [key],
  );
  for (let i = 0; i < 5; i += 1) {
    await runWorkerTick({ now: new Date() });
    const row = await h.sql(`SELECT state FROM scheduled_jobs WHERE job_key=$1`, [key]);
    if (row.rows[0].state === "FAILED") break;
  }
  const row = await h.sql(`SELECT state, last_error FROM scheduled_jobs WHERE job_key=$1`, [key]);
  assert.equal(row.rows[0].state, "FAILED");
  assert.match(String(row.rows[0].last_error), /UNKNOWN_JOB_TYPE/);
  const audit = await h.sql(
    `SELECT count(*)::int AS n FROM audit_logs WHERE action='WORKER_JOB_FAILED' AND reason LIKE '%MYSTERY_JOB%'`,
  );
  assert.ok(audit.rows[0].n >= 1, "应有 WORKER_JOB_FAILED 告警审计");
});
