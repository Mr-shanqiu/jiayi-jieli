import { it, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { startHarness, type Harness } from "./harness.ts";

/**
 * T-10 借还与验收 + T-11 清洗结算。
 *
 * 覆盖：付款后才披露地址、出库照片与物态、单方声明不构成签收/收回、
 * 可信收回才起算 48h、验收通过即退押金、并发验收与超时只生效一次、
 * 清洗按实结算与差额退款、无凭证全退、卫生/结构检查阻止恢复可借。
 */
let h: Harness;
let pngBuffer: Buffer;
let reviewer: ReturnType<Harness["client"]>;

type Client = ReturnType<Harness["client"]>;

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

async function upload(client: Client, csrf: string, purpose: "DRESS" | "HANDOVER" | "CLEANING" | "DISPUTE", n = 3): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i += 1) {
    const res = await fetch(`${h.url}/api/v1/uploads?purpose=${purpose}`, {
      method: "POST",
      headers: {
        "content-type": "image/png",
        "x-csrf-token": csrf,
        cookie: [...client.cookieJar.entries()].map(([k, v]) => `${k}=${v}`).join("; "),
        "x-forwarded-for": `10.70.${i + 1}.${Math.floor(Math.random() * 200)}`,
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
  await client.login(h.phone(), title);
  await h.grantIdentity(title);
  const csrf = await client.me();
  const created = await client.post("/api/v1/dresses", {}, { csrf });
  const id = created.body.data.dressId as string;
  const photos = await upload(client, csrf, "DRESS", 4);
  const patched = await client.patch(
    `/api/v1/dresses/${id}/draft`,
    { expectedVersion: created.body.data.version, title, ...DRAFT, ...overrides, photoAssetIds: photos },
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
  return { client, csrf, addressId: address.body.data.id as string, phone };
}

type Dress = { client: Client; csrf: string; id: string; revision: string };
type Borrower = Awaited<ReturnType<typeof borrowerWithAddress>>;

async function freshDress(title: string, overrides: Record<string, unknown> = {}): Promise<Dress> {
  return publishDress(title, overrides);
}

/** 读取订单当前视图，版本号总是最新，避免用例里手写 +1。 */
async function getOrder(client: Client, orderId: string) {
  const res = await client.get(`/api/v1/orders/${orderId}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.data as { id: string; state: string; version: number; amounts: { depositFen: number; cleaningCapFen: number } };
}

async function requestOrder(dress: Dress, borrower: Borrower, body: Record<string, unknown> = {}) {
  const created = await borrower.client.post(
    "/api/v1/orders",
    {
      dressId: dress.id,
      revisionId: dress.revision,
      useStart: "2027-02-10",
      useEnd: "2027-02-11",
      deliveryMethod: "SHIPPING",
      addressId: borrower.addressId,
      applicationText: "春天婚礼，想借这件缎面主纱在仪式上使用，会按约定日期寄回并保持整洁。",
      acceptedPolicyVersion: "v1-draft",
      ...body,
    },
    { csrf: borrower.csrf, headers: { "idempotency-key": randomUUID() } },
  );
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body.data as { id: string; version: number };
}

async function approveOrder(dress: Dress, orderId: string) {
  const current = await getOrder(dress.client, orderId);
  const approve = await dress.client.post(`/api/v1/orders/${orderId}/approve`, { expectedVersion: current.version }, { csrf: dress.csrf });
  assert.equal(approve.status, 200, JSON.stringify(approve.body));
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

/** 造一笔已支付确认的订单。 */
async function paidOrder(dress: Dress, borrower: Borrower, body: Record<string, unknown> = {}) {
  const requested = await requestOrder(dress, borrower, body);
  await approveOrder(dress, requested.id);
  const order = await payOrder(borrower, requested.id);
  assert.equal(order.state, "CONFIRMED");
  return { orderId: order.id, order };
}

async function dispatchByOwner(dress: Dress, orderId: string, mode: "SHIPPING" | "SAME_CITY" = "SHIPPING") {
  const current = await getOrder(dress.client, orderId);
  const assets = await upload(dress.client, dress.csrf, "HANDOVER", 3);
  const res = await dress.client.post(
    `/api/v1/orders/${orderId}/dispatch`,
    {
      expectedVersion: current.version,
      mode,
      assetIds: assets,
      ...(mode === "SHIPPING" ? { carrierCode: "SF", trackingNo: `SF${Date.now()}` } : {}),
    },
    { csrf: dress.csrf },
  );
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.data as { state: string; handoverEventId: string };
}

async function receiveByBorrower(borrower: Borrower, orderId: string, condition: "OK" | "ISSUE" = "OK") {
  const current = await getOrder(borrower.client, orderId);
  const assets = await upload(borrower.client, borrower.csrf, "HANDOVER", 1);
  const body =
    condition === "OK"
      ? { expectedVersion: current.version, assetIds: assets, condition, confirmReceived: true }
      : {
          expectedVersion: current.version,
          assetIds: assets,
          condition,
          issueType: "DAMAGE",
          note: "裙摆左侧有一处明显勾丝，照片已经上传。",
          confirmReceived: true,
        };
  const res = await borrower.client.post(`/api/v1/orders/${orderId}/receive`, body, { csrf: borrower.csrf });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.data as { state: string; handoverEventId: string; issue: boolean };
}

async function returnByBorrower(borrower: Borrower, orderId: string) {
  const current = await getOrder(borrower.client, orderId);
  const assets = await upload(borrower.client, borrower.csrf, "HANDOVER", 3);
  const res = await borrower.client.post(
    `/api/v1/orders/${orderId}/return`,
    { expectedVersion: current.version, mode: "SHIPPING", carrierCode: "SF", trackingNo: `SF${Date.now()}`, assetIds: assets },
    { csrf: borrower.csrf },
  );
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.data as { state: string; handoverEventId: string; overdue: boolean };
}

/** 所有者声明收回 + 借用者确认 → 进入 INSPECTING。 */
async function confirmReturn(dress: Dress, borrower: Borrower, orderId: string) {
  const current = await getOrder(dress.client, orderId);
  const assets = await upload(dress.client, dress.csrf, "HANDOVER", 3);
  const claim = await dress.client.post(
    `/api/v1/orders/${orderId}/receive-return`,
    { expectedVersion: current.version, assetIds: assets, note: "已收到" },
    { csrf: dress.csrf },
  );
  assert.equal(claim.status, 200, JSON.stringify(claim.body));
  assert.equal(claim.body.data.pendingConfirmation, true);
  const pending = await getOrder(borrower.client, orderId);
  const confirm = await borrower.client.post(
    `/api/v1/orders/${orderId}/confirm-return-handover`,
    { expectedVersion: pending.version, handoverEventId: claim.body.data.handoverEventId },
    { csrf: borrower.csrf },
  );
  assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
  return claim.body.data as { handoverEventId: string };
}

async function inspectByOwner(dress: Dress, orderId: string, result: "PASS" | "CLAIM" = "PASS") {
  const current = await getOrder(dress.client, orderId);
  const assets = await upload(dress.client, dress.csrf, "HANDOVER", 1);
  const evidence = result === "CLAIM" ? await upload(dress.client, dress.csrf, "DISPUTE", 2) : [];
  const body =
    result === "PASS"
      ? { expectedVersion: current.version, result, assetIds: assets, note: "完好" }
      : {
          expectedVersion: current.version,
          result,
          assetIds: assets,
          claim: {
            type: "DAMAGE",
            requestedFen: 5000,
            description: "裙摆勾丝明显，已上传前后对比照片与报价。",
            evidenceAssetIds: evidence,
          },
        };
  const res = await dress.client.post(`/api/v1/orders/${orderId}/inspect`, body, { csrf: dress.csrf });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.data as { state: string; depositRefundFen: number };
}

/** 走到 INSPECTING 的完整前置：支付 → 发出 → 签收 → 归还 → 确认收回。 */
async function orderAtInspection(dress: Dress, borrower: Borrower) {
  const { orderId, order } = await paidOrder(dress, borrower);
  await dispatchByOwner(dress, orderId);
  await receiveByBorrower(borrower, orderId);
  await returnByBorrower(borrower, orderId);
  await confirmReturn(dress, borrower, orderId);
  const inspecting = await getOrder(borrower.client, orderId);
  assert.equal(inspecting.state, "INSPECTING");
  return { orderId, order, inspecting };
}

/** 走到 CLEANING 的完整前置。 */
async function orderAtCleaning(dress: Dress, borrower: Borrower) {
  const { orderId, inspecting } = await orderAtInspection(dress, borrower);
  const result = await inspectByOwner(dress, orderId, "PASS");
  assert.equal(result.state, "CLEANING");
  return { orderId, inspecting };
}

before(async () => {
  h = await startHarness();
  pngBuffer = await sharp({ create: { width: 900, height: 1200, channels: 3, background: { r: 232, g: 228, b: 222 } } })
    .png()
    .toBuffer();
  reviewer = h.client();
  await reviewer.login(h.phone(), "履约审核员");
  await h.sql(`INSERT INTO staff_roles (user_id, role) SELECT id, 'REVIEWER' FROM users WHERE nickname='履约审核员'`);
  await h.sql(`INSERT INTO staff_mfa (user_id, encrypted_secret, verified_at) SELECT id, 'x', now() FROM users WHERE nickname='履约审核员'`);
  await h.assureStaff("履约审核员");
});

after(async () => {
  await h.close();
});

it("AC-067 未支付不披露地址、不能发货；付款后才按必要范围可见", async () => {
  const dress = await freshDress("地址保护礼服");
  const borrower = await borrowerWithAddress("地址保护用户");
  const requested = await requestOrder(dress, borrower);
  const approved = await approveOrder(dress, requested.id);

  const beforePay = await borrower.client.get(`/api/v1/orders/${approved.id}/contact`);
  assert.equal(beforePay.status, 409, "付款确认前不披露地址");
  assert.equal(beforePay.body.error.code, "PAYMENT_UNVERIFIED");

  // 即使把照片等材料都准备好，未支付的订单也不能发货。
  const assets = await upload(dress.client, dress.csrf, "HANDOVER", 3);
  const dispatchBeforePay = await dress.client.post(
    `/api/v1/orders/${approved.id}/dispatch`,
    { expectedVersion: approved.version, mode: "SHIPPING", carrierCode: "SF", trackingNo: "SF123456", assetIds: assets },
    { csrf: dress.csrf },
  );
  assert.equal(dispatchBeforePay.status, 409, JSON.stringify(dispatchBeforePay.body));

  await payOrder(borrower, approved.id);
  const borrowerView = await borrower.client.get(`/api/v1/orders/${approved.id}/contact`);
  assert.equal(borrowerView.status, 200, JSON.stringify(borrowerView.body));
  assert.equal(borrowerView.body.data.role, "BORROWER");
  assert.ok(borrowerView.body.data.phoneMasked.includes("****"), "手机号只给脱敏形式");

  const ownerView = await dress.client.get(`/api/v1/orders/${approved.id}/contact`);
  assert.equal(ownerView.status, 200, JSON.stringify(ownerView.body));
  assert.equal(ownerView.body.data.role, "OWNER");
  // 衣主要能寄出：必须看到收件人与地址，但手机号仍脱敏。
  assert.equal(ownerView.body.data.recipient, "地址保护用户");
  assert.ok(ownerView.body.data.detail.includes("文三路"), "衣主需要看到收件地址才能寄出");
  assert.ok(ownerView.body.data.phoneMasked.includes("****"), "手机号只给脱敏形式");
  // 任何一方都拿不到完整手机号。
  assert.ok(!JSON.stringify(ownerView.body.data).includes(borrower.phone), "不返回完整手机号");
});

it("AC-068 发出需 3 张照片，订单 OUTBOUND、实物 IN_CIRCULATION，历史照片只能追加", async () => {
  const dress = await freshDress("发出礼服");
  const borrower = await borrowerWithAddress("发出用户");
  const { orderId, order } = await paidOrder(dress, borrower);

  const twoPhotos = await upload(dress.client, dress.csrf, "HANDOVER", 2);
  const tooFew = await dress.client.post(
    `/api/v1/orders/${orderId}/dispatch`,
    { expectedVersion: order.version, mode: "SHIPPING", carrierCode: "SF", trackingNo: "SF0001", assetIds: twoPhotos },
    { csrf: dress.csrf },
  );
  assert.equal(tooFew.status, 422, "少于 3 张应拒绝");

  const result = await dispatchByOwner(dress, orderId);
  assert.equal(result.state, "OUTBOUND");
  const dressRow = await h.sql(`SELECT physical_state FROM dresses WHERE id=$1`, [dress.id]);
  assert.equal(dressRow.rows[0].physical_state, "IN_CIRCULATION");
  const reservation = await h.sql(`SELECT state FROM reservations WHERE order_id=$1`, [orderId]);
  assert.equal(reservation.rows[0].state, "ACTIVE");
  // 交接记录只增不改：重复发出会被状态机拒绝，不会覆盖已有照片。
  const threeMore = await upload(dress.client, dress.csrf, "HANDOVER", 3);
  const again = await dress.client.post(
    `/api/v1/orders/${orderId}/dispatch`,
    { expectedVersion: (await getOrder(dress.client, orderId)).version, mode: "SHIPPING", carrierCode: "SF", trackingNo: "SF0002", assetIds: threeMore },
    { csrf: dress.csrf },
  );
  assert.equal(again.status, 409, JSON.stringify(again.body));
  const handovers = await h.sql(`SELECT count(*)::int AS n, min(array_length(asset_ids,1))::int AS photos FROM handover_events WHERE order_id=$1 AND direction='OUTBOUND'`, [orderId]);
  assert.equal(handovers.rows[0].n, 1, "历史交接记录没有被覆盖或重复");
  assert.equal(handovers.rows[0].photos, 3, "首次出库照片仍是 3 张，未被覆盖");
});

it("AC-069/070 邮寄无确认不算签收；同城单方声明不算可信收到", async () => {
  // 邮寄：所有者发出后订单停在 OUTBOUND，只有借用者账号确认才推进。
  const shippingDress = await freshDress("邮寄礼服");
  const shippingBorrower = await borrowerWithAddress("邮寄用户");
  const shipped = await paidOrder(shippingDress, shippingBorrower);
  await dispatchByOwner(shippingDress, shipped.orderId);
  const stillOutbound = await getOrder(shippingBorrower.client, shipped.orderId);
  assert.equal(stillOutbound.state, "OUTBOUND", "单方发货不构成签收");
  await receiveByBorrower(shippingBorrower, shipped.orderId);
  assert.equal((await getOrder(shippingBorrower.client, shipped.orderId)).state, "IN_USE");

  // 同城：所有者点击“已交付”后仍是 OUTBOUND，需借用者确认。
  const cityDress = await freshDress("同城礼服", { deliveryMethods: ["SAME_CITY"] });
  const cityBorrower = await borrowerWithAddress("同城用户");
  const { orderId } = await paidOrder(cityDress, cityBorrower, {
    deliveryMethod: "SAME_CITY",
    addressId: undefined,
    meetupArea: "杭州西湖区",
  });
  await dispatchByOwner(cityDress, orderId, "SAME_CITY");
  const beforeConfirm = await getOrder(cityBorrower.client, orderId);
  assert.equal(beforeConfirm.state, "OUTBOUND", "所有者单方声明不能变成可信已收到");
  const confirm = await cityBorrower.client.post(
    `/api/v1/orders/${orderId}/confirm-outbound`,
    { expectedVersion: beforeConfirm.version },
    { csrf: cityBorrower.csrf },
  );
  assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
  assert.equal((await getOrder(cityBorrower.client, orderId)).state, "IN_USE");
});

it("AC-071 签收有问题：不强迫确认完好，记录问题并生成运营待办", async () => {
  const dress = await freshDress("问题签收礼服");
  const borrower = await borrowerWithAddress("问题签收用户");
  const { orderId } = await paidOrder(dress, borrower);
  await dispatchByOwner(dress, orderId);
  const received = await receiveByBorrower(borrower, orderId, "ISSUE");
  assert.equal(received.issue, true);
  assert.equal((await getOrder(borrower.client, orderId)).state, "IN_USE");
  const cases = await h.sql(`SELECT count(*)::int AS n FROM operational_cases WHERE type='QUALITY_ISSUE_REPORTED' AND resource_id=$1`, [orderId]);
  assert.equal(cases.rows[0].n, 1);
});

it("AC-072/073 未核验不起算；未来时间被拒；确认后 48h 起算，验收通过立即退押金", async () => {
  const dress = await freshDress("验收礼服");
  const borrower = await borrowerWithAddress("验收用户");
  const { orderId } = await paidOrder(dress, borrower);
  await dispatchByOwner(dress, orderId);
  await receiveByBorrower(borrower, orderId);
  await returnByBorrower(borrower, orderId);

  // 伪造/未来收回时间直接拒绝。
  const returning = await getOrder(dress.client, orderId);
  const assets = await upload(dress.client, dress.csrf, "HANDOVER", 3);
  const future = await dress.client.post(
    `/api/v1/orders/${orderId}/receive-return`,
    { expectedVersion: returning.version, assetIds: assets, receivedAt: new Date(Date.now() + 3600_000).toISOString() },
    { csrf: dress.csrf },
  );
  assert.equal(future.status, 422, JSON.stringify(future.body));
  assert.ok(future.body.error.fieldErrors.receivedAt, "未来时间应给出字段错误");

  await confirmReturn(dress, borrower, orderId);
  const inspecting = await getOrder(borrower.client, orderId);
  assert.equal(inspecting.state, "INSPECTING");
  const created = await h.sql(`SELECT return_received_at, deadline_at FROM inspections WHERE order_id=$1`, [orderId]);
  const hours = (new Date(created.rows[0].deadline_at).getTime() - new Date(created.rows[0].return_received_at).getTime()) / 3600_000;
  assert.equal(hours, 48, "48h 倒计时从可信收回时间起算");

  const result = await inspectByOwner(dress, orderId, "PASS");
  assert.equal(result.depositRefundFen, 20000, "押金立即全额退款");
  assert.equal((await getOrder(borrower.client, orderId)).state, "CLEANING");
  const refund = await h.sql(`SELECT state, total_fen FROM refunds WHERE order_id=$1 AND reason_code='INSPECTION_PASSED'`, [orderId]);
  assert.equal(refund.rows[0].total_fen, "20000");
});

it("AC-074 可信收回满 48h 无人处理：自动退押金、写审计并通知", async () => {
  const dress = await freshDress("超时验收礼服");
  const borrower = await borrowerWithAddress("超时验收用户");
  const { orderId } = await orderAtInspection(dress, borrower);

  const { runInspectionTimeouts } = await import("../src/services/fulfillment.ts");
  const processed = await runInspectionTimeouts(new Date(Date.now() + 49 * 3600_000));
  assert.ok(processed >= 1);
  assert.equal((await getOrder(borrower.client, orderId)).state, "CLEANING");
  const refund = await h.sql(`SELECT state, total_fen FROM refunds WHERE order_id=$1 AND reason_code='INSPECTION_TIMED_OUT'`, [orderId]);
  assert.equal(refund.rows[0].total_fen, "20000");
  const notice = await h.sql(`SELECT count(*)::int AS n FROM notifications WHERE event_key=$1`, [`order-inspection-timeout:${orderId}`]);
  assert.equal(notice.rows[0].n, 1);
  const audit = await h.sql(`SELECT count(*)::int AS n FROM audit_logs WHERE action='ORDER_INSPECTION_TIMED_OUT' AND resource_id=$1`, [orderId]);
  assert.equal(audit.rows[0].n, 1);
});

it("AC-075 验收通过与超时并发：只一方生效，押金退款只有一笔", async () => {
  const dress = await freshDress("并发验收礼服");
  const borrower = await borrowerWithAddress("并发验收用户");
  const { orderId } = await orderAtInspection(dress, borrower);
  const current = await getOrder(dress.client, orderId);
  const assets = await upload(dress.client, dress.csrf, "HANDOVER", 1);

  const { runInspectionTimeouts } = await import("../src/services/fulfillment.ts");
  const [inspect] = await Promise.all([
    dress.client.post(
      `/api/v1/orders/${orderId}/inspect`,
      { expectedVersion: current.version, result: "PASS", assetIds: assets },
      { csrf: dress.csrf },
    ),
    runInspectionTimeouts(new Date(Date.now() + 49 * 3600_000)),
  ]);
  assert.ok([200, 409].includes(inspect.status), JSON.stringify(inspect.body));
  const refunds = await h.sql(`SELECT count(*)::int AS n FROM refunds WHERE order_id=$1`, [orderId]);
  assert.equal(refunds.rows[0].n, 1, "押金退款只产生一笔");
  const inspection = await h.sql(`SELECT state FROM inspections WHERE order_id=$1`, [orderId]);
  assert.ok(["PASSED", "TIMED_OUT"].includes(inspection.rows[0].state));
  assert.equal((await getOrder(borrower.client, orderId)).state, "CLEANING");
});

it("AC-076/077/080 清洗按实结算：差额退借用者、不超过上限、重复审核不重复结算", async () => {
  const dress = await freshDress("清洗结算礼服");
  const borrower = await borrowerWithAddress("清洗结算用户");
  const { orderId } = await orderAtCleaning(dress, borrower);
  const cleaning = await getOrder(dress.client, orderId);
  const invoice = await upload(dress.client, dress.csrf, "CLEANING", 1);
  const record = await dress.client.post(
    `/api/v1/orders/${orderId}/cleaning`,
    {
      expectedVersion: cleaning.version,
      merchantName: "洁净干洗店",
      serviceDate: "2026-10-20",
      actualFen: 10000,
      invoiceAssetIds: invoice,
    },
    { csrf: dress.csrf },
  );
  assert.equal(record.status, 200, JSON.stringify(record.body));

  // AC-079：运营必须能取到待审队列，凭证不能提交后无人处理。
  const queue = await reviewer.get("/api/v1/admin/cleaning-records?state=PENDING");
  assert.equal(queue.status, 200, JSON.stringify(queue.body));
  const item = queue.body.data.items.find((row: { id: string }) => row.id === record.body.data.cleaningRecordId);
  assert.ok(item, "待审凭证应出现在运营队列里");
  assert.equal(item.actualFen, 10000);
  assert.equal(item.capFen, 12800);

  // 超过上限的批准被拒绝（AC-077）。
  const over = await reviewer.post(
    `/api/v1/admin/cleaning-records/${record.body.data.cleaningRecordId}/review`,
    { decision: "APPROVE", approvedFen: 18000 },
    { csrf: await reviewer.me() },
  );
  assert.equal(over.status, 422, JSON.stringify(over.body));

  const ok = await reviewer.post(
    `/api/v1/admin/cleaning-records/${record.body.data.cleaningRecordId}/review`,
    { decision: "APPROVE", approvedFen: 10000 },
    { csrf: await reviewer.me() },
  );
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.data.refundFen, 2800, "12800 − 10000 = 2800 退回借用者");
  assert.equal(ok.body.data.settlement.state, "BLOCKED", "收款人资格未认证，结算进入运营处理");
  const diff = await h.sql(`SELECT total_fen FROM refunds WHERE order_id=$1 AND reason_code='CLEANING_DIFFERENCE'`, [orderId]);
  assert.equal(diff.rows[0].total_fen, "2800");

  // AC-080：同一条凭证再次审核不会重复退款或结算。
  const replay = await reviewer.post(
    `/api/v1/admin/cleaning-records/${record.body.data.cleaningRecordId}/review`,
    { decision: "APPROVE", approvedFen: 10000 },
    { csrf: await reviewer.me() },
  );
  assert.equal(replay.status, 409, JSON.stringify(replay.body));
  const refundCount = await h.sql(`SELECT count(*)::int AS n FROM refunds WHERE order_id=$1`, [orderId]);
  assert.equal(refundCount.rows[0].n, 2, "押金 + 清洗差额各一笔，没有重复");
  const settlements = await h.sql(`SELECT count(*)::int AS n FROM settlements WHERE order_id=$1`, [orderId]);
  assert.equal(settlements.rows[0].n, 1);
});

it("AC-078 无有效凭证补正：逾期后清洗费全退，仍需完成清洗检查", async () => {
  const dress = await freshDress("无凭证礼服");
  const borrower = await borrowerWithAddress("无凭证用户");
  const { orderId } = await orderAtCleaning(dress, borrower);
  const cleaning = await getOrder(dress.client, orderId);
  const invoice = await upload(dress.client, dress.csrf, "CLEANING", 1);
  const record = await dress.client.post(
    `/api/v1/orders/${orderId}/cleaning`,
    { expectedVersion: cleaning.version, merchantName: "某干洗店", serviceDate: "2026-10-20", actualFen: 9000, invoiceAssetIds: invoice },
    { csrf: dress.csrf },
  );
  const rejected = await reviewer.post(
    `/api/v1/admin/cleaning-records/${record.body.data.cleaningRecordId}/review`,
    { decision: "REJECT", note: "凭证看不清金额" },
    { csrf: await reviewer.me() },
  );
  assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
  assert.equal(rejected.body.data.state, "CORRECTION_REQUIRED");

  const { expireCleaningCorrections } = await import("../src/services/fulfillment.ts");
  const processed = await expireCleaningCorrections(new Date(Date.now() + 4 * 24 * 3600_000));
  assert.ok(processed >= 1);
  const refund = await h.sql(`SELECT total_fen FROM refunds WHERE order_id=$1 AND reason_code='CLEANING_NO_EVIDENCE'`, [orderId]);
  assert.equal(refund.rows[0].total_fen, "12800", "清洗费全额退回");
  // 退款不等于履约完成：实物仍在 CLEANING，必须清洗与安全检查。
  assert.equal((await getOrder(borrower.client, orderId)).state, "CLEANING");
});

it("AC-081/082 卫检未通过不能恢复可借；通过后 COMPLETED、礼服 READY、占用释放", async () => {
  const dress = await freshDress("完成礼服");
  const borrower = await borrowerWithAddress("完成用户");
  const { orderId } = await orderAtCleaning(dress, borrower);
  const cleaning = await getOrder(dress.client, orderId);

  const notSafe = await dress.client.post(
    `/api/v1/orders/${orderId}/cleaning-ready`,
    { expectedVersion: cleaning.version, hygieneConfirmed: false, structureConfirmed: true, assetIds: [] },
    { csrf: dress.csrf },
  );
  assert.equal(notSafe.status, 422, JSON.stringify(notSafe.body));
  assert.equal((await getOrder(dress.client, orderId)).state, "CLEANING");
  const dressStill = await h.sql(`SELECT physical_state FROM dresses WHERE id=$1`, [dress.id]);
  assert.notEqual(dressStill.rows[0].physical_state, "READY", "安全检查未通过不得设为可借");

  const done = await dress.client.post(
    `/api/v1/orders/${orderId}/cleaning-ready`,
    { expectedVersion: cleaning.version, hygieneConfirmed: true, structureConfirmed: true, assetIds: [] },
    { csrf: dress.csrf },
  );
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const completed = await getOrder(borrower.client, orderId);
  assert.equal(completed.state, "COMPLETED");
  const dressRow = await h.sql(`SELECT physical_state FROM dresses WHERE id=$1`, [dress.id]);
  assert.equal(dressRow.rows[0].physical_state, "READY");
  const reservation = await h.sql(`SELECT state FROM reservations WHERE order_id=$1`, [orderId]);
  assert.equal(reservation.rows[0].state, "RELEASED");

  // 资金可能仍在处理中，但履约完成已成立；不假装资金已结清。
  const closed = await h.sql(`SELECT financially_closed_at FROM orders WHERE id=$1`, [orderId]);
  assert.equal(closed.rows[0].financially_closed_at, null, "资金未结清时不假装已关闭");
});

it("时间线只返回安全投影：事件与交接记录，不含地址与对象存储路径", async () => {
  const dress = await freshDress("时间线礼服");
  const borrower = await borrowerWithAddress("时间线用户");
  const { orderId } = await paidOrder(dress, borrower);
  await dispatchByOwner(dress, orderId);
  const timeline = await borrower.client.get(`/api/v1/orders/${orderId}/timeline`);
  assert.equal(timeline.status, 200);
  const text = JSON.stringify(timeline.body.data);
  assert.ok(!text.includes("文三路"), "时间线不能含完整地址");
  assert.ok(!text.includes("object_key"));
  assert.ok(timeline.body.data.events.length >= 3);
  assert.ok(timeline.body.data.handovers.length >= 1);
  assert.equal(timeline.body.data.handovers[0].direction, "OUTBOUND");
});
