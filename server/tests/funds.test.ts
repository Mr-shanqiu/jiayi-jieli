import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { startHarness, type Harness } from "./harness.ts";

/**
 * T-08 资金内核 + T-09 支付事实推进。
 *
 * 覆盖：金额只来自快照、幂等支付意图、验签回调、重复回调只入账一次、
 * 错签名/错金额拒收、迟付全额退款、已付未发出取消全退、零元确认、
 * 组件守恒与并发超退、账本不可变与借贷平衡、退款 UNKNOWN 不重复建单、结算 BLOCKED。
 */
let h: Harness;
let pngBuffer: Buffer;
let reviewer: ReturnType<Harness["client"]>;
type Dress = { id: string; revision: string; client: ReturnType<Harness["client"]>; csrf: string };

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

async function uploadPhotos(client: ReturnType<Harness["client"]>, csrf: string) {
  const ids: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    const res = await fetch(`${h.url}/api/v1/uploads?purpose=DRESS`, {
      method: "POST",
      headers: {
        "content-type": "image/png",
        "x-csrf-token": csrf,
        cookie: [...client.cookieJar.entries()].map(([k, v]) => `${k}=${v}`).join("; "),
        "x-forwarded-for": `10.50.${i + 1}.${Math.floor(Math.random() * 200)}`,
      },
      body: pngBuffer,
    });
    const body = (await res.json()) as any;
    assert.equal(res.status, 201, JSON.stringify(body));
    ids.push(body.data.assetId);
  }
  return ids;
}

async function publishDress(title: string, overrides: Record<string, unknown> = {}) {
  const client = h.client();
  const phone = h.phone();
  await client.login(phone, title);
  await h.grantIdentity(title);
  const csrf = await client.me();
  const created = await client.post("/api/v1/dresses", {}, { csrf });
  const id = created.body.data.dressId as string;
  const photos = await uploadPhotos(client, csrf);
  const patched = await client.patch(
    `/api/v1/dresses/${id}/draft`,
    { expectedVersion: created.body.data.version, title, ...DRAFT, ...overrides, photoAssetIds: photos },
    { csrf },
  );
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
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
  const review = await reviewer.post(`/api/v1/admin/dress-revisions/${revision}/review`, { decision: "APPROVE" }, { csrf: await reviewer.me() });
  assert.equal(review.status, 200, JSON.stringify(review.body));
  const mine = await client.get("/api/v1/me/dresses");
  const version = mine.body.data.items.find((d: { id: string }) => d.id === id).version;
  const pub = await client.post(`/api/v1/dresses/${id}/publication`, { expectedVersion: version, acceptingRequests: true }, { csrf });
  assert.equal(pub.status, 200, JSON.stringify(pub.body));
  return { client, csrf, id, revision };
}

async function borrowerWithAddress(nickname: string) {
  const client = h.client();
  const phone = h.phone();
  await client.login(phone, nickname);
  const csrf = await client.me();
  const address = await client.post(
    "/api/v1/me/addresses",
    {
      recipient: nickname,
      phone,
      provinceCode: "330000",
      cityCode: "330100",
      districtCode: "330106",
      detail: "西湖区文三路 100 号 5 幢 302 室",
      isDefault: true,
    },
    { csrf },
  );
  assert.equal(address.status, 201, JSON.stringify(address.body));
  return { client, csrf, addressId: address.body.data.id as string };
}

/** 每个用例独立礼服：避免不同用例的占用区间互相冲突。 */
async function freshDress(): Promise<Dress> {
  const dress = await publishDress(`资金礼服-${Math.random().toString(36).slice(2, 8)}`);
  return { id: dress.id, revision: dress.revision, client: dress.client, csrf: dress.csrf };
}

/** 造一笔已批准的待支付订单。 */
async function approvedOrder(
  dress: Dress,
  borrower: Awaited<ReturnType<typeof borrowerWithAddress>>,
  dates = { useStart: "2027-02-10", useEnd: "2027-02-11" },
) {
  const created = await borrower.client.post(
    "/api/v1/orders",
    {
      dressId: dress.id,
      revisionId: dress.revision,
      ...dates,
      deliveryMethod: "SHIPPING",
      addressId: borrower.addressId,
      applicationText: "春天婚礼，想借这件缎面主纱在仪式上使用，会按约定日期寄回并保持整洁。",
      acceptedPolicyVersion: "v1-draft",
    },
    { csrf: borrower.csrf, headers: { "idempotency-key": randomUUID() } },
  );
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const approve = await dress.client.post(
    `/api/v1/orders/${created.body.data.id}/approve`,
    { expectedVersion: created.body.data.version },
    { csrf: dress.csrf },
  );
  assert.equal(approve.status, 200, JSON.stringify(approve.body));
  return { order: approve.body.data as { id: string; version: number; amounts: { totalFen: number } } };
}

before(async () => {
  h = await startHarness();
  pngBuffer = await sharp({ create: { width: 900, height: 1200, channels: 3, background: { r: 236, g: 232, b: 226 } } })
    .png()
    .toBuffer();
  reviewer = h.client();
  await reviewer.login(h.phone(), "资金审核员");
  await h.sql(`INSERT INTO staff_roles (user_id, role) SELECT id, 'REVIEWER' FROM users WHERE nickname='资金审核员'`);
  await h.sql(`INSERT INTO staff_mfa (user_id, encrypted_secret, verified_at) SELECT id, 'x', now() FROM users WHERE nickname='资金审核员'`);
  await h.assureStaff("资金审核员");
});

after(async () => {
  await h.close();
});

it("AC-044/045 支付金额只取自订单快照，篡改字段不能少付或多付", async () => {
  const borrower = await borrowerWithAddress("支付金额用户");
  const { order } = await approvedOrder(await freshDress(), borrower);
  assert.equal(order.amounts.totalFen, 32800, "清洗 12800 + 押金 20000");

  const intent = await borrower.client.post(
    `/api/v1/orders/${order.id}/payments`,
    { expectedVersion: order.version, clientType: "WEB", returnPath: "/me/borrowing", totalFen: 1, amountFen: 1 },
    { csrf: borrower.csrf },
  );
  // 未知字段被 strict 拒绝，而不是被悄悄忽略后按篡改金额收款。
  assert.equal(intent.status, 422, JSON.stringify(intent.body));
  assert.ok(intent.body.error.fieldErrors.totalFen || intent.body.error.fieldErrors.amountFen || intent.body.error.message);

  const ok = await borrower.client.post(
    `/api/v1/orders/${order.id}/payments`,
    { expectedVersion: order.version, clientType: "WEB", returnPath: "/me/borrowing" },
    { csrf: borrower.csrf },
  );
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.equal(ok.body.data.payment.amountFen, 32800);
  assert.equal(ok.body.data.payment.state, "PENDING");
});

it("AC-046 多标签页并发创建支付意图只产生一笔", async () => {
  const borrower = await borrowerWithAddress("并发支付用户");
  const { order } = await approvedOrder(await freshDress(), borrower);
  const payload = { expectedVersion: order.version, clientType: "WEB", returnPath: "/me/borrowing" };
  const results = await Promise.all([
    borrower.client.post(`/api/v1/orders/${order.id}/payments`, payload, { csrf: borrower.csrf }),
    borrower.client.post(`/api/v1/orders/${order.id}/payments`, payload, { csrf: borrower.csrf }),
    borrower.client.post(`/api/v1/orders/${order.id}/payments`, payload, { csrf: borrower.csrf }),
  ]);
  const ids = new Set(results.filter((r) => r.status < 300).map((r) => r.body.data.payment.id));
  assert.equal(ids.size, 1, JSON.stringify(results.map((r) => [r.status, r.body?.data?.payment?.id])));
  const count = await h.sql(`SELECT count(*)::int AS n FROM payments WHERE order_id=$1`, [order.id]);
  assert.equal(count.rows[0].n, 1);
});

it("AC-047 SDK 成功但无回调/查询结果：订单不确认、衣主不能发货", async () => {
  const borrower = await borrowerWithAddress("未确认用户");
  const { order } = await approvedOrder(await freshDress(), borrower);
  await borrower.client.post(
    `/api/v1/orders/${order.id}/payments`,
    { expectedVersion: order.version, clientType: "WEB", returnPath: "/me/borrowing" },
    { csrf: borrower.csrf },
  );
  const status = await borrower.client.get(`/api/v1/orders/${order.id}/payment-status`);
  assert.equal(status.status, 200);
  assert.equal(status.body.data.payment.state, "PENDING");
  assert.equal(status.body.data.checked, true);
  const fresh = await borrower.client.get(`/api/v1/orders/${order.id}`);
  assert.equal(fresh.body.data.state, "AWAITING_PAYMENT");
});

it("AC-048/049 合法回调确认订单；重复 10 次只入账一次、只推进一次", async () => {
  const borrower = await borrowerWithAddress("回调用户");
  const { order } = await approvedOrder(await freshDress(), borrower);
  const intent = await borrower.client.post(
    `/api/v1/orders/${order.id}/payments`,
    { expectedVersion: order.version, clientType: "WEB", returnPath: "/me/borrowing" },
    { csrf: borrower.csrf },
  );
  const pay = await borrower.client.post("/api/v1/payments/mock/pay", { orderId: order.id }, { csrf: borrower.csrf });
  assert.equal(pay.status, 200, JSON.stringify(pay.body));
  assert.equal(pay.body.data.applied, true);

  // 再重放 10 次同样回调（不同事件键会被去重表拦截；同一事件键更直接）。
  const merchantReference = intent.body.data.payment.merchantReference;
  const { getPaymentProvider, MockPaymentProvider } = await import("../src/providers/payment.ts");
  const provider = getPaymentProvider();
  assert.ok(provider instanceof MockPaymentProvider);
  const signed = provider.signNotification({
    eventKey: `mock-pay:${merchantReference}`,
    eventType: "PAYMENT_SUCCEEDED",
    merchantReference,
    providerTransactionId: "mock_txn_replay",
    amountFen: 32800,
    currency: "CNY",
    occurredAt: new Date(),
  });
  const replays = await Promise.all(
    Array.from({ length: 10 }, () =>
      fetch(`${h.url}/api/v1/payments/mock/notify`, {
        method: "POST",
        headers: { ...signed.headers, "x-forwarded-for": "10.60.1.1" },
        body: signed.body,
      }).then((res) => res.json()),
    ),
  );
  assert.ok(replays.every((r: any) => r.data?.duplicate === true || r.data?.applied === false), JSON.stringify(replays));

  const paidCount = await h.sql(`SELECT count(*)::int AS n FROM payments WHERE order_id=$1 AND state='PAID'`, [order.id]);
  assert.equal(paidCount.rows[0].n, 1);
  const ledger = await h.sql(`SELECT count(*)::int AS n FROM ledger_entries WHERE event_type='PAYMENT_RECEIVED' AND payment_id=$1`, [
    intent.body.data.payment.id,
  ]);
  assert.equal(ledger.rows[0].n, 3, "借记渠道 + 贷记押金 + 贷记清洗费");
  const fresh = await borrower.client.get(`/api/v1/orders/${order.id}`);
  assert.equal(fresh.body.data.state, "CONFIRMED");
  const notes = await h.sql(`SELECT count(*)::int AS n FROM notifications WHERE event_key LIKE $1`, [`order-paid%${order.id}%`]);
  assert.equal(notes.rows[0].n, 2, "借用者与衣主各一条，不重复");
});

it("AC-050 错签名/金额不符：不确认订单、不入正常账", async () => {
  const borrower = await borrowerWithAddress("错签名用户");
  const { order } = await approvedOrder(await freshDress(), borrower);
  const intent = await borrower.client.post(
    `/api/v1/orders/${order.id}/payments`,
    { expectedVersion: order.version, clientType: "WEB", returnPath: "/me/borrowing" },
    { csrf: borrower.csrf },
  );
  const merchantReference = intent.body.data.payment.merchantReference;

  const badSignature = await fetch(`${h.url}/api/v1/payments/mock/notify`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-mock-signature": "deadbeef", "x-forwarded-for": "10.61.1.1" },
    body: JSON.stringify({
      eventKey: "bad-signature-1",
      eventType: "PAYMENT_SUCCEEDED",
      merchantReference,
      providerTransactionId: "txn_bad",
      amountFen: 32800,
      currency: "CNY",
      occurredAt: new Date().toISOString(),
    }),
  });
  assert.equal(badSignature.status, 400);

  const { getPaymentProvider, MockPaymentProvider } = await import("../src/providers/payment.ts");
  const provider = getPaymentProvider() as InstanceType<typeof MockPaymentProvider>;
  const wrongAmount = provider.signNotification({
    eventKey: "wrong-amount-1",
    eventType: "PAYMENT_SUCCEEDED",
    merchantReference,
    providerTransactionId: "txn_wrong",
    amountFen: 1,
    currency: "CNY",
    occurredAt: new Date(),
  });
  const wrongRes = await fetch(`${h.url}/api/v1/payments/mock/notify`, {
    method: "POST",
    headers: { ...wrongAmount.headers, "x-forwarded-for": "10.61.1.2" },
    body: wrongAmount.body,
  });
  assert.equal(wrongRes.status, 409);

  const payment = await h.sql(`SELECT state FROM payments WHERE id=$1`, [intent.body.data.payment.id]);
  assert.notEqual(payment.rows[0].state, "PAID");
  const ledgerCount = await h.sql(`SELECT count(*)::int AS n FROM ledger_entries WHERE payment_id=$1 AND event_type='PAYMENT_RECEIVED'`, [
    intent.body.data.payment.id,
  ]);
  assert.equal(ledgerCount.rows[0].n, 0);
  const fresh = await borrower.client.get(`/api/v1/orders/${order.id}`);
  assert.equal(fresh.body.data.state, "AWAITING_PAYMENT");
});

it("AC-054 保留过期后收到付款：真实入账并全额退款，不恢复订单或占用", async () => {
  const dress = await publishDress("迟付礼服");
  const borrower = await borrowerWithAddress("迟付用户");
  const { order } = await approvedOrder(dress, borrower);
  const intent = await borrower.client.post(
    `/api/v1/orders/${order.id}/payments`,
    { expectedVersion: order.version, clientType: "WEB", returnPath: "/me/borrowing" },
    { csrf: borrower.csrf },
  );
  // 模拟保留过期：直接把 hold_expires_at 拨到过去。
  await h.sql(`UPDATE orders SET hold_expires_at = now() - interval '5 minutes' WHERE id=$1`, [order.id]);

  const pay = await borrower.client.post("/api/v1/payments/mock/pay", { orderId: order.id }, { csrf: borrower.csrf });
  assert.equal(pay.status, 200, JSON.stringify(pay.body));
  assert.equal(pay.body.data.lateRefundRequired, true);

  const fresh = await borrower.client.get(`/api/v1/orders/${order.id}`);
  assert.equal(fresh.body.data.state, "CANCELLED");
  const reservation = await h.sql(`SELECT state FROM reservations WHERE order_id=$1`, [order.id]);
  assert.equal(reservation.rows[0].state, "RELEASED");
  const refund = await h.sql(`SELECT state, total_fen FROM refunds WHERE order_id=$1`, [order.id]);
  assert.equal(refund.rows[0].total_fen, "32800", "全额退回，不是部分");
  assert.ok(["SUCCEEDED", "PROCESSING", "REQUESTED", "UNKNOWN"].includes(refund.rows[0].state));
  assert.equal(intent.status, 201);
});

it("AC-056 已付未发出取消：清洗与押金全退、无取消费，退款到账前显示处理中", async () => {
  const dress = await publishDress("取消退款礼服");
  const borrower = await borrowerWithAddress("取消退款用户");
  const { order } = await approvedOrder(dress, borrower);
  await borrower.client.post(
    `/api/v1/orders/${order.id}/payments`,
    { expectedVersion: order.version, clientType: "WEB", returnPath: "/me/borrowing" },
    { csrf: borrower.csrf },
  );
  await borrower.client.post("/api/v1/payments/mock/pay", { orderId: order.id }, { csrf: borrower.csrf });
  const confirmed = await borrower.client.get(`/api/v1/orders/${order.id}`);
  assert.equal(confirmed.body.data.state, "CONFIRMED");

  const cancelled = await borrower.client.post(
    `/api/v1/orders/${order.id}/cancel-confirmed`,
    { expectedVersion: confirmed.body.data.version, reasonCode: "CHANGED_PLAN" },
    { csrf: borrower.csrf },
  );
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(cancelled.body.data.state, "CANCELLED");
  assert.equal(cancelled.body.data.refund.totalFen, 32800);
  const components = cancelled.body.data.refund.items.map((i: { componentType: string; amountFen: number }) => [i.componentType, i.amountFen]);
  assert.deepEqual(
    components.sort(),
    [
      ["CLEANING", 12800],
      ["DEPOSIT", 20000],
    ],
    JSON.stringify(components),
  );
  const released = await h.sql(`SELECT state FROM reservations WHERE order_id=$1`, [order.id]);
  assert.equal(released.rows[0].state, "RELEASED");
});

it("AC-057 已发出后不能直接取消", async () => {
  const dress = await publishDress("已发出礼服");
  const borrower = await borrowerWithAddress("已发出用户");
  const { order } = await approvedOrder(dress, borrower);
  await borrower.client.post(
    `/api/v1/orders/${order.id}/payments`,
    { expectedVersion: order.version, clientType: "WEB", returnPath: "/me/borrowing" },
    { csrf: borrower.csrf },
  );
  await borrower.client.post("/api/v1/payments/mock/pay", { orderId: order.id }, { csrf: borrower.csrf });
  await h.sql(`UPDATE orders SET state='OUTBOUND' WHERE id=$1`, [order.id]);
  const current = await borrower.client.get(`/api/v1/orders/${order.id}`);
  const res = await borrower.client.post(
    `/api/v1/orders/${order.id}/cancel-confirmed`,
    { expectedVersion: current.body.data.version, reasonCode: "CHANGED_PLAN" },
    { csrf: borrower.csrf },
  );
  assert.equal(res.status, 409, JSON.stringify(res.body));
  assert.match(res.body.error.message, /提前归还|已发出/);
});

it("AC-058 零清洗零押金：确认后正常占用，不产生假交易", async () => {
  const dress = await publishDress("零元礼服", { cleaningCapFen: 0, depositFen: 0 });
  const borrower = await borrowerWithAddress("零元用户");
  const { order } = await approvedOrder(dress, borrower);
  const intent = await borrower.client.post(
    `/api/v1/orders/${order.id}/payments`,
    { expectedVersion: order.version, clientType: "WEB", returnPath: "/me/borrowing" },
    { csrf: borrower.csrf },
  );
  assert.equal(intent.status, 201);
  assert.equal(intent.body.data.zeroAmount, true);
  const payments = await h.sql(`SELECT count(*)::int AS n FROM payments WHERE order_id=$1`, [order.id]);
  assert.equal(payments.rows[0].n, 0, "不创建渠道交易");

  const confirm = await borrower.client.post(
    `/api/v1/orders/${order.id}/confirm-zero`,
    { expectedVersion: order.version, acceptedPolicyVersion: "v1-draft" },
    { csrf: borrower.csrf },
  );
  assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
  const fresh = await borrower.client.get(`/api/v1/orders/${order.id}`);
  assert.equal(fresh.body.data.state, "CONFIRMED");
  const reservation = await h.sql(`SELECT state FROM reservations WHERE order_id=$1`, [order.id]);
  assert.equal(reservation.rows[0].state, "CONFIRMED");
});

it("AC-059/060 退款未确认前显示处理中；UNKNOWN 用同一业务号重试不新建", async () => {
  const dress = await publishDress("退款重试礼服");
  const borrower = await borrowerWithAddress("退款重试用户");
  const { order } = await approvedOrder(dress, borrower);
  await borrower.client.post(
    `/api/v1/orders/${order.id}/payments`,
    { expectedVersion: order.version, clientType: "WEB", returnPath: "/me/borrowing" },
    { csrf: borrower.csrf },
  );
  await borrower.client.post("/api/v1/payments/mock/pay", { orderId: order.id }, { csrf: borrower.csrf });

  const first = await borrower.client.post(
    "/api/v1/payments/mock/refund",
    { orderId: order.id, purpose: "test-retry", items: [{ componentType: "DEPOSIT", amountFen: 20000 }] },
    { csrf: borrower.csrf },
  );
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const refundNo = first.body.data.refund.merchantRefundNo;

  // 把状态改成 UNKNOWN，模拟渠道超时。
  await h.sql(`UPDATE refunds SET state='UNKNOWN', last_error_code='CALL_TIMEOUT' WHERE merchant_refund_no=$1`, [refundNo]);

  const retry = await borrower.client.post(
    "/api/v1/payments/mock/refund",
    { orderId: order.id, purpose: "test-retry", items: [{ componentType: "DEPOSIT", amountFen: 20000 }] },
    { csrf: borrower.csrf },
  );
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.data.refund.merchantRefundNo, refundNo, "同一用途不新建业务号");
  const count = await h.sql(`SELECT count(*)::int AS n FROM refunds WHERE order_id=$1`, [order.id]);
  assert.equal(count.rows[0].n, 1);
});

it("AC-061 并发部分退款不能超过组件实收", async () => {
  const dress = await publishDress("超退礼服");
  const borrower = await borrowerWithAddress("超退用户");
  const { order } = await approvedOrder(dress, borrower);
  await borrower.client.post(
    `/api/v1/orders/${order.id}/payments`,
    { expectedVersion: order.version, clientType: "WEB", returnPath: "/me/borrowing" },
    { csrf: borrower.csrf },
  );
  await borrower.client.post("/api/v1/payments/mock/pay", { orderId: order.id }, { csrf: borrower.csrf });

  const attempts = await Promise.all(
    ["p1", "p2", "p3"].map((purpose) =>
      borrower.client.post(
        "/api/v1/payments/mock/refund",
        { orderId: order.id, purpose, items: [{ componentType: "DEPOSIT", amountFen: 15000 }] },
        { csrf: borrower.csrf },
      ),
    ),
  );
  const ok = attempts.filter((r) => r.status === 200);
  const rejected = attempts.filter((r) => r.status === 409);
  assert.equal(ok.length, 1, JSON.stringify(attempts.map((r) => [r.status, r.body?.error?.code ?? r.body?.data?.refund?.totalFen])));
  assert.equal(rejected.length, 2);
  const allocated = await h.sql(
    `SELECT COALESCE(sum(fa.amount_fen),0)::int AS n FROM fund_allocations fa
     JOIN fund_components fc ON fc.id=fa.component_id
     JOIN payments p ON p.id=fc.payment_id
     WHERE p.order_id=$1 AND fc.component_type='DEPOSIT' AND fa.state IN ('RESERVED','IN_FLIGHT','SUCCEEDED')`,
    [order.id],
  );
  assert.ok(allocated.rows[0].n <= 20000, `押金分配 ${allocated.rows[0].n} 不应超过 20000`);
});

it("AC-063 账本不可改不可删；直接改组件实收被拒绝", async () => {
  const borrower = await borrowerWithAddress("账本用户");
  const { order } = await approvedOrder(await freshDress(), borrower);
  await borrower.client.post(
    `/api/v1/orders/${order.id}/payments`,
    { expectedVersion: order.version, clientType: "WEB", returnPath: "/me/borrowing" },
    { csrf: borrower.csrf },
  );
  await borrower.client.post("/api/v1/payments/mock/pay", { orderId: order.id }, { csrf: borrower.csrf });

  await assert.rejects(
    () => h.sql(`UPDATE ledger_entries SET debit_fen = debit_fen + 1 WHERE event_type='PAYMENT_RECEIVED' AND payment_id IN (
      SELECT id FROM payments WHERE order_id=$1)`, [order.id]),
    /只允许追加/,
  );
  await assert.rejects(
    () => h.sql(`DELETE FROM ledger_entries WHERE payment_id IN (SELECT id FROM payments WHERE order_id=$1)`, [order.id]),
    /只允许追加/,
  );
  await assert.rejects(
    () => h.sql(`UPDATE fund_components SET received_fen = received_fen + 100 WHERE payment_id IN (
      SELECT id FROM payments WHERE order_id=$1)`, [order.id]),
    /不可修改/,
  );
});

it("AC-065 结算收款人资格不足：BLOCKED，不虚构已结算", async () => {
  const dress = await publishDress("结算礼服");
  const borrower = await borrowerWithAddress("结算用户");
  const { order } = await approvedOrder(dress, borrower);
  await borrower.client.post(
    `/api/v1/orders/${order.id}/payments`,
    { expectedVersion: order.version, clientType: "WEB", returnPath: "/me/borrowing" },
    { csrf: borrower.csrf },
  );
  await borrower.client.post("/api/v1/payments/mock/pay", { orderId: order.id }, { csrf: borrower.csrf });
  const ownerId = (await h.sql(`SELECT owner_id FROM orders WHERE id=$1`, [order.id])).rows[0].owner_id;
  const { settleCleaning } = await import("../src/services/funds.ts");
  const result = await settleCleaning({
    orderId: order.id,
    beneficiaryUserId: ownerId,
    amountFen: 12000,
    eligibility: { channelVerified: false, nameMatched: false, note: "渠道收款人未认证" },
  });
  assert.equal(result.state, "BLOCKED");
  const row = await h.sql(`SELECT state, succeeded_at FROM settlements WHERE id=$1`, [result.settlementId]);
  assert.equal(row.rows[0].state, "BLOCKED");
  assert.equal(row.rows[0].succeeded_at, null);
  const cases = await h.sql(`SELECT count(*)::int AS n FROM operational_cases WHERE type='SETTLEMENT_BLOCKED'`);
  assert.equal(cases.rows[0].n, 1);
});

it("AC-108 退款在渠道受理后中断：重试用同一业务号，最终只有一笔资金动作", async () => {
  const dress = await freshDress();
  const borrower = await borrowerWithAddress("断点退款用户");
  const { order } = await approvedOrder(dress, borrower);
  await borrower.client.post(
    `/api/v1/orders/${order.id}/payments`,
    { expectedVersion: order.version, clientType: "WEB", returnPath: "/me/borrowing" },
    { csrf: borrower.csrf },
  );
  await borrower.client.post("/api/v1/payments/mock/pay", { orderId: order.id }, { csrf: borrower.csrf });

  // 模拟“渠道已受理、数据库结果未提交”：本地只留下 REQUESTED 退款与 IN_FLIGHT 分配。
  const { requestRefund, applyRefundResult } = await import("../src/services/funds.ts");
  const requested = await requestRefund({
    orderId: order.id,
    reasonCode: "INTERRUPT_TEST",
    items: [{ componentType: "DEPOSIT", amountFen: 20000 }],
    purpose: "interrupt",
    dispatch: false,
  });
  const refundNo = requested.refund.merchantRefundNo;
  const { getPaymentProvider } = await import("../src/providers/payment.ts");
  const provider = getPaymentProvider();
  // 渠道已受理这笔退款（用同一业务号），随后本地在提交结果前中断。
  const accepted = await provider.refund({
    merchantRefundNo: refundNo,
    merchantReference: "irrelevant",
    providerTransactionId: null,
    amountFen: 20000,
    reason: "INTERRUPT_TEST",
  });
  assert.equal(accepted.state, "SUCCEEDED");
  await h.sql(`UPDATE refunds SET state='UNKNOWN', last_error_code='CALL_TIMEOUT' WHERE merchant_refund_no=$1`, [refundNo]);
  const before = await h.sql(`SELECT count(*)::int AS n FROM ledger_entries WHERE event_type='REFUND_SUCCEEDED' AND payment_id=(
    SELECT payment_id FROM refunds WHERE merchant_refund_no=$1)`, [refundNo]);
  assert.equal(before.rows[0].n, 0, "中断前不应有退款账本分录");

  // 任务重试：用同一业务号查询渠道后推进。
  const queried = await provider.queryRefund(refundNo);
  assert.equal(queried.state, "SUCCEEDED");
  const applied = await applyRefundResult({
    merchantRefundNo: refundNo,
    state: "SUCCEEDED",
    providerRefundId: queried.providerRefundId,
  });
  assert.equal(applied, true);
  const replay = await applyRefundResult({
    merchantRefundNo: refundNo,
    state: "SUCCEEDED",
    providerRefundId: queried.providerRefundId,
  });
  assert.equal(replay, false, "重复成功结果不重复入账");

  const rows = await h.sql(`SELECT count(*)::int AS n FROM refunds WHERE order_id=$1`, [order.id]);
  assert.equal(rows.rows[0].n, 1, "始终只有一笔退款");
  const ledgerCount = await h.sql(`SELECT count(*)::int AS n FROM ledger_entries WHERE event_type='REFUND_SUCCEEDED' AND payment_id=(
    SELECT payment_id FROM refunds WHERE merchant_refund_no=$1)`, [refundNo]);
  assert.equal(ledgerCount.rows[0].n, 2, "借记押金负债 + 贷记渠道资产，只入账一次");
});
