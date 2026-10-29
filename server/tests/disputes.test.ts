import { it, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { startHarness, type Harness } from "./harness.ts";

/**
 * T-12 争议与质量问题。
 *
 * 覆盖 AC-083…AC-095：
 * - 无完整证据不冻结；有证据只冻结主张金额，其余押金立即退（AC-085/086）。
 * - 超过上限/已退余额被服务端拒绝，不产生负余额（AC-087）。
 * - 方案版本化：旧同意不继承、部分接受生成新版本（AC-089）。
 * - 双方接受同版本只赔付一次、并发幂等、资金守恒（AC-090）。
 * - 14 天无协议释放保留并退押金（AC-091）。
 * - 法律保全需第二人复核、到期失效（AC-092）。
 * - 免押订单不能凭空扣款（AC-093）；他人证据不可见（AC-094）。
 * - 质量责任免收清洗费，且结算被阻止（AC-083）；争议期间实物仍可恢复可借（AC-095）。
 * - 遗失终止履约：RETIRED + COMPLETED（AC-084）。
 */
let h: Harness;
let pngBuffer: Buffer;
let reviewer: ReturnType<Harness["client"]>;
let support: ReturnType<Harness["client"]>;
let finance: ReturnType<Harness["client"]>;

type Client = ReturnType<Harness["client"]>;

const DRAFT = {
  category: "WEDDING_DRESS",
  cityCode: "330100",
  story: "婚礼结束后一直仔细收着，希望它能继续被温柔对待，陪另一个人走过重要的一天。",
  sizeLabels: ["M"],
  measurements: { bustCm: 86, waistCm: 68, lengthCm: 150, heightMinCm: 158, heightMaxCm: 172, adjustable: true },
  condition: { purchaseYear: 2023, priorUseCount: 1, conditionLevel: "EXCELLENT", hasDefects: false },
  accessories: [{ key: "veil", name: "头纱", quantity: 1, condition: "完好" }],
  cleaningCapFen: 12800,
  depositFen: 20000,
  agreedValueFen: 100000,
  cleaningInstructions: "干洗，避免高温熨烫蕾丝部分。",
  deliveryMethods: ["SHIPPING"],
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
        "x-forwarded-for": `10.90.${i + 1}.${Math.floor(Math.random() * 200)}`,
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

async function getOrder(client: Client, orderId: string) {
  const res = await client.get(`/api/v1/orders/${orderId}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.data as { id: string; state: string; version: number };
}

async function requestOrder(dress: Dress, borrower: Borrower) {
  const created = await borrower.client.post(
    "/api/v1/orders",
    {
      dressId: dress.id,
      revisionId: dress.revision,
      useStart: "2027-03-10",
      useEnd: "2027-03-11",
      deliveryMethod: "SHIPPING",
      addressId: borrower.addressId,
      applicationText: "婚礼仪式想借这件主纱，会按约定日期寄回并保持整洁，也会配合验收和清洗。",
      acceptedPolicyVersion: "v1-draft",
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

async function paidOrder(dress: Dress, borrower: Borrower) {
  const requested = await requestOrder(dress, borrower);
  await approveOrder(dress, requested.id);
  const order = await payOrder(borrower, requested.id);
  assert.equal(order.state, "CONFIRMED");
  return { orderId: order.id, order };
}

async function dispatchByOwner(dress: Dress, orderId: string) {
  const current = await getOrder(dress.client, orderId);
  const assets = await upload(dress.client, dress.csrf, "HANDOVER", 3);
  const res = await dress.client.post(
    `/api/v1/orders/${orderId}/dispatch`,
    { expectedVersion: current.version, mode: "SHIPPING", assetIds: assets, carrierCode: "SF", trackingNo: `SF${Date.now()}` },
    { csrf: dress.csrf },
  );
  assert.equal(res.status, 200, JSON.stringify(res.body));
}

async function receiveByBorrower(borrower: Borrower, orderId: string) {
  const current = await getOrder(borrower.client, orderId);
  const assets = await upload(borrower.client, borrower.csrf, "HANDOVER", 1);
  const res = await borrower.client.post(
    `/api/v1/orders/${orderId}/receive`,
    { expectedVersion: current.version, assetIds: assets, condition: "OK", confirmReceived: true },
    { csrf: borrower.csrf },
  );
  assert.equal(res.status, 200, JSON.stringify(res.body));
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
}

async function confirmReturn(dress: Dress, borrower: Borrower, orderId: string) {
  const current = await getOrder(dress.client, orderId);
  const assets = await upload(dress.client, dress.csrf, "HANDOVER", 3);
  const claim = await dress.client.post(
    `/api/v1/orders/${orderId}/receive-return`,
    { expectedVersion: current.version, assetIds: assets, note: "已收到" },
    { csrf: dress.csrf },
  );
  assert.equal(claim.status, 200, JSON.stringify(claim.body));
  const pending = await getOrder(borrower.client, orderId);
  const confirm = await borrower.client.post(
    `/api/v1/orders/${orderId}/confirm-return-handover`,
    { expectedVersion: pending.version, handoverEventId: claim.body.data.handoverEventId },
    { csrf: borrower.csrf },
  );
  assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
}

/** 支付 → 发出 → 签收 → 归还 → 确认收回；停在 INSPECTING。 */
async function orderAtInspection(dress: Dress, borrower: Borrower) {
  const { orderId } = await paidOrder(dress, borrower);
  await dispatchByOwner(dress, orderId);
  await receiveByBorrower(borrower, orderId);
  await returnByBorrower(borrower, orderId);
  await confirmReturn(dress, borrower, orderId);
  const inspecting = await getOrder(borrower.client, orderId);
  assert.equal(inspecting.state, "INSPECTING");
  return { orderId };
}

/** 验收时提出索赔（会走 openDispute），进入 CLEANING + 争议。 */
async function claimAtInspection(dress: Dress, orderId: string, requestedFen = 5000, evidenceCount = 2) {
  const current = await getOrder(dress.client, orderId);
  const assets = await upload(dress.client, dress.csrf, "HANDOVER", 1);
  const evidence = await upload(dress.client, dress.csrf, "DISPUTE", evidenceCount);
  const res = await dress.client.post(
    `/api/v1/orders/${orderId}/inspect`,
    {
      expectedVersion: current.version,
      result: "CLAIM",
      assetIds: assets,
      claim: {
        type: "DAMAGE",
        requestedFen,
        description: "裙摆左侧有一处明显勾丝，附上前后的对比照片和清洗报价。",
        evidenceAssetIds: evidence,
      },
    },
    { csrf: dress.csrf },
  );
  return { res, evidence };
}

async function currentDispute(client: Client, orderId: string) {
  const res = await client.get(`/api/v1/orders/${orderId}/dispute`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.data as {
    dispute: null | {
      id: string;
      state: string;
      requestedFen: number;
      reservedFen: number;
      version: number;
      resolutionDueAt: string;
      legalHold: null | { reference: string; reviewed: boolean };
    };
    proposals: Array<{
      version: number;
      compensationFen: number;
      refundFen: number;
      borrowerAcceptedAt: string | null;
      ownerAcceptedAt: string | null;
      superseded: boolean;
      proposedByRole: string | null;
    }>;
    evidence: Array<{ id: string; submittedByRole: string; assetIds: string[]; assetCount: number; statement: string | null }>;
  };
}

before(async () => {
  h = await startHarness();
  pngBuffer = await sharp({ create: { width: 900, height: 1200, channels: 3, background: { r: 230, g: 226, b: 220 } } })
    .png()
    .toBuffer();
  reviewer = h.client();
  await reviewer.login(h.phone(), "争议审核员");
  await h.sql(`INSERT INTO staff_roles (user_id, role) SELECT id, 'REVIEWER' FROM users WHERE nickname='争议审核员'`);
  await h.sql(`INSERT INTO staff_mfa (user_id, encrypted_secret, verified_at) SELECT id, 'x', now() FROM users WHERE nickname='争议审核员'`);
  await h.assureStaff("争议审核员");

  support = h.client();
  await support.login(h.phone(), "争议客服");
  await h.sql(`INSERT INTO staff_roles (user_id, role) SELECT id, 'SUPPORT' FROM users WHERE nickname='争议客服'`);
  await h.sql(`INSERT INTO staff_mfa (user_id, encrypted_secret, verified_at) SELECT id, 'y', now() FROM users WHERE nickname='争议客服'`);
  await h.assureStaff("争议客服");

  finance = h.client();
  await finance.login(h.phone(), "争议财务");
  await h.sql(`INSERT INTO staff_roles (user_id, role) SELECT id, 'FINANCE' FROM users WHERE nickname='争议财务'`);
  await h.sql(`INSERT INTO staff_mfa (user_id, encrypted_secret, verified_at) SELECT id, 'z', now() FROM users WHERE nickname='争议财务'`);
  await h.assureStaff("争议财务");
});

after(async () => {
  await h.close();
});

it("AC-085 伪争议没有完整证据：不冻结押金，也不凭空扣钱", async () => {
  const dress = await publishDress("证据不足礼服");
  const borrower = await borrowerWithAddress("证据不足借用者");
  const { orderId } = await orderAtInspection(dress, borrower);

  // 验收时只给 1 张证据（schema 就要求 ≥2）→ 422，验收状态不推进。
  const { res } = await claimAtInspection(dress, orderId, 5000, 1);
  assert.equal(res.status, 422, JSON.stringify(res.body));
  const order = await getOrder(borrower.client, orderId);
  assert.equal(order.state, "INSPECTING", "证据不足不能进入索赔，也不能开始冻结");
  const dispute = await h.sql(`SELECT count(*)::text AS n FROM disputes WHERE order_id=$1`, [orderId]);
  assert.equal(Number(dispute.rows[0].n), 0, "没有有效冻结");

  // 直接调争议接口偷渡空证据也会被拒绝，而不是建一条“零冻结”的假争议。
  const direct = await dress.client.post(
    `/api/v1/orders/${orderId}/disputes`,
    { type: "DAMAGE", requestedFen: 5000, description: "裙摆有勾丝，需要处理。", evidenceAssetIds: [] },
    { csrf: dress.csrf },
  );
  assert.equal(direct.status, 422, JSON.stringify(direct.body));
});

it("AC-086 完整证据主张 50 元：保留 50 元，其余 150 元押金立即退款", async () => {
  const dress = await publishDress("部分保留礼服");
  const borrower = await borrowerWithAddress("部分保留借用者");
  const { orderId } = await orderAtInspection(dress, borrower);

  const { res } = await claimAtInspection(dress, orderId, 5000, 2);
  assert.equal(res.status, 200, JSON.stringify(res.body));

  const view = await currentDispute(dress.client, orderId);
  assert.ok(view.dispute);
  assert.equal(view.dispute!.requestedFen, 5000);
  assert.equal(view.dispute!.reservedFen, 5000, "只冻结主张的 50 元");
  assert.equal(view.dispute!.state, "OPEN");

  // 其余 150 元押金已申请退款（DISPUTE_UNCONTESTED_DEPOSIT）。
  const refund = await h.sql(
    `SELECT r.total_fen, r.state, r.reason_code FROM refunds r WHERE r.order_id=$1 AND r.reason_code='DISPUTE_UNCONTESTED_DEPOSIT'`,
    [orderId],
  );
  assert.equal(refund.rows.length, 1);
  assert.equal(Number(refund.rows[0].total_fen), 15000);

  // 借用者收到通知，且押金可用余额只剩被冻结的 50 元。
  const notice = await h.sql(`SELECT title FROM notifications WHERE user_id=(SELECT id FROM users WHERE nickname='部分保留借用者') AND event_key LIKE 'dispute-opened:%'`);
  assert.ok(notice.rows.length >= 1, "借用者必须被通知");

  // 借用者也能读到争议，但看不到衣主上传的原图 ID（AC-094 同源规则）。
  const borrowerView = await currentDispute(borrower.client, orderId);
  assert.equal(borrowerView.evidence.length, 1);
  assert.deepEqual(borrowerView.evidence[0]!.assetIds, [], "对方的证据只给数量");
  assert.equal(borrowerView.evidence[0]!.assetCount, 2);
});

it("AC-087 主张超过上限或与已有保留冲突：服务端拒绝，不产生负余额", async () => {
  const dress = await publishDress("超额主张礼服");
  const borrower = await borrowerWithAddress("超额主张借用者");
  const { orderId } = await orderAtInspection(dress, borrower);
  const { res } = await claimAtInspection(dress, orderId, 5000, 2);
  assert.equal(res.status, 200, JSON.stringify(res.body));

  // 已有进行中的争议时再开一笔 → 409，不允许两笔争议争同一笔押金。
  const extra = await dress.client.post(
    `/api/v1/orders/${orderId}/disputes`,
    {
      type: "DAMAGE",
      requestedFen: 1000,
      description: "还有一处新的破损需要补充主张。",
      evidenceAssetIds: await upload(dress.client, dress.csrf, "DISPUTE", 2),
    },
    { csrf: dress.csrf },
  );
  assert.equal(extra.status, 409, JSON.stringify(extra.body));
  assert.equal(extra.body.error.code, "ORDER_STATE_CONFLICT");

  // 直接构造一笔主张金额超过押金的请求（绕过验收接口的 schema），必须 422。
  const other = await publishDress("超额独立礼服");
  const otherBorrower = await borrowerWithAddress("超额独立借用者");
  const otherOrder = await paidOrder(other, otherBorrower);
  const overClaim = await other.client.post(
    `/api/v1/orders/${otherOrder.orderId}/disputes`,
    {
      type: "DAMAGE",
      requestedFen: 50000,
      description: "主张金额远高于押金与约定价值，不应该被接受。",
      evidenceAssetIds: await upload(other.client, other.csrf, "DISPUTE", 2),
    },
    { csrf: other.csrf },
  );
  assert.equal(overClaim.status, 422, JSON.stringify(overClaim.body));
  assert.equal(overClaim.body.error.code, "DISPUTE_AMOUNT_INVALID");
  // 没有建立任何争议/负余额。
  const none = await h.sql(`SELECT count(*)::text AS n FROM disputes WHERE order_id=$1`, [otherOrder.orderId]);
  assert.equal(Number(none.rows[0].n), 0);
});

it("AC-089 双方接受不同版本：不生效；旧版本同意不继承", async () => {
  const dress = await publishDress("版本争议礼服");
  const borrower = await borrowerWithAddress("版本争议借用者");
  const { orderId } = await orderAtInspection(dress, borrower);
  await claimAtInspection(dress, orderId, 5000, 2);
  const view = await currentDispute(dress.client, orderId);
  const disputeId = view.dispute!.id;

  // 衣主提 V1（赔 50、退 0）；借用者提 V2（赔 20、退 30）→ V1 作废。
  const v1 = await dress.client.post(
    `/api/v1/disputes/${disputeId}/proposals`,
    { compensationFen: 5000, refundFen: 0, rationale: "勾丝需要专门修补，报价 50 元。", proposedByRole: "OWNER" },
    { csrf: dress.csrf },
  );
  assert.equal(v1.status, 201, JSON.stringify(v1.body));
  assert.equal(v1.body.data.versionNo, 1);

  const v2 = await borrower.client.post(
    `/api/v1/disputes/${disputeId}/proposals`,
    { compensationFen: 2000, refundFen: 3000, rationale: "只同意承担部分责任，其余押金应退回。", proposedByRole: "BORROWER" },
    { csrf: borrower.csrf },
  );
  assert.equal(v2.status, 201, JSON.stringify(v2.body));
  assert.equal(v2.body.data.versionNo, 2);

  // 衣主接受已经作废的 V1 → 409 VERSION_CONFLICT。
  const stale = await dress.client.post(
    `/api/v1/disputes/${disputeId}/proposals/1/accept`,
    { proposalVersion: 1, role: "OWNER" },
    { csrf: dress.csrf },
  );
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.equal(stale.body.error.code, "VERSION_CONFLICT");

  // V2 上双方都同意才生效；只有一方接受时不建任何赔付。
  const acceptOwner = await dress.client.post(
    `/api/v1/disputes/${disputeId}/proposals/2/accept`,
    { proposalVersion: 2, role: "OWNER" },
    { csrf: dress.csrf },
  );
  assert.equal(acceptOwner.status, 200, JSON.stringify(acceptOwner.body));
  assert.equal(acceptOwner.body.data.bothAccepted, false);
  const allocations = await h.sql(`SELECT count(*)::text AS n FROM fund_allocations WHERE business_ref=$1`, [`compensation:${disputeId}`]);
  assert.equal(Number(allocations.rows[0].n), 0, "只有一方接受不能分配赔付");
});

it("AC-090 双方接受同一版本并发确认：赔付只执行一次，资金守恒", async () => {
  const dress = await publishDress("并发确认礼服");
  const borrower = await borrowerWithAddress("并发确认借用者");
  const { orderId } = await orderAtInspection(dress, borrower);
  await claimAtInspection(dress, orderId, 5000, 2);
  const view = await currentDispute(dress.client, orderId);
  const disputeId = view.dispute!.id;

  await dress.client.post(
    `/api/v1/disputes/${disputeId}/proposals`,
    { compensationFen: 5000, refundFen: 0, rationale: "双方各退一步，按 50 元赔付结案。", proposedByRole: "OWNER" },
    { csrf: dress.csrf },
  );
  const [a, b] = await Promise.all([
    dress.client.post(`/api/v1/disputes/${disputeId}/proposals/1/accept`, { proposalVersion: 1, role: "OWNER" }, { csrf: dress.csrf }),
    borrower.client.post(`/api/v1/disputes/${disputeId}/proposals/1/accept`, { proposalVersion: 1, role: "BORROWER" }, { csrf: borrower.csrf }),
  ]);
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(b.status, 200, JSON.stringify(b.body));

  // 再点一次“接受”不能重复分配。
  const again = await borrower.client.post(
    `/api/v1/disputes/${disputeId}/proposals/1/accept`,
    { proposalVersion: 1, role: "BORROWER" },
    { csrf: borrower.csrf },
  );
  assert.equal(again.status, 200, JSON.stringify(again.body));

  const compensation = await h.sql(
    `SELECT count(*)::text AS n, COALESCE(sum(amount_fen),0)::text AS total FROM fund_allocations WHERE business_ref=$1`,
    [`compensation:${disputeId}`],
  );
  assert.equal(Number(compensation.rows[0].n), 1, "赔付分配只能有一条");
  assert.equal(Number(compensation.rows[0].total), 5000);

  // 资金守恒：押金实收 20000 = 未争议退款 15000 + 赔付 5000，可用 0。
  const conservation = await h.sql(
    `SELECT fc.received_fen,
            COALESCE((SELECT sum(fa.amount_fen) FROM fund_allocations fa WHERE fa.component_id=fc.id AND fa.state IN ('RESERVED','IN_FLIGHT','SUCCEEDED')),0) AS allocated
     FROM fund_components fc JOIN payments p ON p.id=fc.payment_id
     WHERE p.order_id=$1 AND fc.component_type='DEPOSIT'`,
    [orderId],
  );
  assert.equal(Number(conservation.rows[0].received_fen), 20000);
  assert.equal(Number(conservation.rows[0].allocated), 20000);
  const disputeRow = await h.sql(`SELECT state, reserved_deposit_fen FROM disputes WHERE id=$1`, [disputeId]);
  assert.equal(disputeRow.rows[0].state, "AGREED");
  assert.equal(Number(disputeRow.rows[0].reserved_deposit_fen), 0, "方案落地后保留必须清零");
});

it("AC-091 借用者不回复：14 天后释放保留并退押金，不把沉默算同意", async () => {
  const dress = await publishDress("十四天礼服");
  const borrower = await borrowerWithAddress("十四天借用者");
  const { orderId } = await orderAtInspection(dress, borrower);
  await claimAtInspection(dress, orderId, 5000, 2);
  const view = await currentDispute(dress.client, orderId);
  const disputeId = view.dispute!.id;

  const { runDisputeDeadlines } = await import("../src/services/dispute.ts");
  const future = new Date(Date.now() + 15 * 86_400_000);
  const processed = await runDisputeDeadlines(future);
  assert.ok(processed >= 1);

  const after = await h.sql(`SELECT state, reserved_deposit_fen, resolution FROM disputes WHERE id=$1`, [disputeId]);
  assert.equal(after.rows[0].state, "RESOLVED");
  assert.equal(after.rows[0].resolution, "DEADLINE_RELEASED");
  assert.equal(Number(after.rows[0].reserved_deposit_fen), 0);

  // 释放出来的 50 元也退给借用者：押金累计退款 20000。
  const refunds = await h.sql(
    `SELECT COALESCE(sum(total_fen),0)::text AS total FROM refunds WHERE order_id=$1 AND state='SUCCEEDED' AND reason_code IN ('DISPUTE_UNCONTESTED_DEPOSIT','DISPUTE_RELEASED')`,
    [orderId],
  );
  assert.equal(Number(refunds.rows[0].total), 20000, "14 天后押金应全部退回");
});

it("AC-092 法律保全：单人不能扩大冻结，第二人复核后才生效，到期失效", async () => {
  const dress = await publishDress("保全礼服");
  const borrower = await borrowerWithAddress("保全借用者");
  const { orderId } = await orderAtInspection(dress, borrower);
  await claimAtInspection(dress, orderId, 5000, 2);
  const view = await currentDispute(dress.client, orderId);
  const disputeId = view.dispute!.id;

  const reviewDueAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
  const recorded = await support.post(
    `/api/v1/admin/disputes/${disputeId}/legal-hold`,
    { reference: "（2026）浙0106民初1234号", scope: "本单押金争议部分", reviewDueAt },
    { csrf: await support.me() },
  );
  assert.equal(recorded.status, 201, JSON.stringify(recorded.body));
  assert.equal(recorded.body.data.state, "PENDING_REVIEW");

  // 录入人自己复核 → 403。
  const selfReview = await support.post(
    `/api/v1/admin/disputes/${disputeId}/legal-hold/review`,
    { decision: "APPROVE" },
    { csrf: await support.me() },
  );
  assert.equal(selfReview.status, 403, JSON.stringify(selfReview.body));

  // 保留仍未扩大：仍处于 OPEN，到期时间没变。
  const stillOpen = await currentDispute(dress.client, orderId);
  assert.equal(stillOpen.dispute!.state, "OPEN");

  // 第二位工作人员复核通过 → EXTERNAL_HOLD。
  const approved = await finance.post(
    `/api/v1/admin/disputes/${disputeId}/legal-hold/review`,
    { decision: "APPROVE", note: "已核对裁定书扫描件。" },
    { csrf: await finance.me() },
  );
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.data.state, "EXTERNAL_HOLD");
  const held = await currentDispute(dress.client, orderId);
  assert.equal(held.dispute!.state, "EXTERNAL_HOLD");
  assert.equal(held.dispute!.legalHold!.reviewed, true);

  // 14 天规则不适用于有效保全：普通到期不会释放。
  const { runDisputeDeadlines } = await import("../src/services/dispute.ts");
  await runDisputeDeadlines(new Date(Date.now() + 15 * 86_400_000));
  const stillHeld = await h.sql(`SELECT state FROM disputes WHERE id=$1`, [disputeId]);
  assert.equal(stillHeld.rows[0].state, "EXTERNAL_HOLD", "有有效保全时不能按 14 天释放");

  // 保全到期未复审 → 自动失效；失效后不再有例外，14 天规则立即接管并释放保留。
  const afterReviewDue = new Date(Date.now() + 31 * 86_400_000);
  await runDisputeDeadlines(afterReviewDue);
  const expired = await h.sql(`SELECT state, resolution, legal_hold_ref, reserved_deposit_fen FROM disputes WHERE id=$1`, [disputeId]);
  assert.equal(expired.rows[0].legal_hold_ref, null, "复审到期后保全必须失效");
  assert.equal(expired.rows[0].state, "RESOLVED", "保全失效后不能再无限冻结");
  assert.equal(expired.rows[0].resolution, "DEADLINE_RELEASED");
  assert.equal(Number(expired.rows[0].reserved_deposit_fen), 0);
});

it("AC-093 免押订单遗失：没有额外扣款能力，只能协商处理", async () => {
  const dress = await publishDress("免押礼服", { depositFen: 0 });
  const borrower = await borrowerWithAddress("免押借用者");
  const { orderId } = await paidOrder(dress, borrower);
  await dispatchByOwner(dress, orderId);
  await receiveByBorrower(borrower, orderId);

  // 遗失争议：请求赔付会因为没有押金可扣而被拒，而不是虚构一条扣款。
  const claim = await dress.client.post(
    `/api/v1/orders/${orderId}/disputes`,
    {
      type: "LOSS",
      requestedFen: 10000,
      description: "礼服在借用期间遗失，无法归还，双方需要协商处理。",
      evidenceAssetIds: await upload(dress.client, dress.csrf, "DISPUTE", 2),
    },
    { csrf: dress.csrf },
  );
  assert.equal(claim.status, 422, JSON.stringify(claim.body));
  assert.equal(claim.body.error.code, "DISPUTE_AMOUNT_INVALID");

  // 支付记录里没有任何免押订单之外的扣款，也没有创建 settlement。
  const charged = await h.sql(`SELECT COALESCE(sum(amount_fen),0)::text AS total FROM payments WHERE order_id=$1 AND state='PAID'`, [orderId]);
  assert.equal(Number(charged.rows[0].total), 12800, "只收过清洗费，没有额外扣款");
  const settlements = await h.sql(`SELECT count(*)::text AS n FROM settlements WHERE order_id=$1 AND type='COMPENSATION'`, [orderId]);
  assert.equal(Number(settlements.rows[0].n), 0);
});

it("AC-083 质量问题成立：免收并退全部清洗费，结算不能再分给衣主", async () => {
  const dress = await publishDress("质量责任礼服");
  const borrower = await borrowerWithAddress("质量责任借用者");
  const { orderId } = await paidOrder(dress, borrower);
  await dispatchByOwner(dress, orderId);
  await receiveByBorrower(borrower, orderId);
  await returnByBorrower(borrower, orderId);
  await confirmReturn(dress, borrower, orderId);

  // 验收通过（押金全退），进入 CLEANING。
  const inspecting = await getOrder(dress.client, orderId);
  const assets = await upload(dress.client, dress.csrf, "HANDOVER", 1);
  const pass = await dress.client.post(
    `/api/v1/orders/${orderId}/inspect`,
    { expectedVersion: inspecting.version, result: "PASS", assetIds: assets },
    { csrf: dress.csrf },
  );
  assert.equal(pass.status, 200, JSON.stringify(pass.body));

  // 衣主先提交清洗凭证（之后质量核验会作废它）。
  const cleaningAssets = await upload(dress.client, dress.csrf, "CLEANING", 1);
  const cleaning = await getOrder(dress.client, orderId);
  const submitted = await dress.client.post(
    `/api/v1/orders/${orderId}/cleaning`,
    {
      expectedVersion: cleaning.version,
      merchantName: "西湖干洗店",
      serviceDate: "2027-03-20",
      actualFen: 12000,
      invoiceAssetIds: cleaningAssets,
    },
    { csrf: dress.csrf },
  );
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));

  // 客服核验为衣主责任（尺寸明显虚假）→ 免收并退全部清洗费。
  const evidence = await upload(support, await support.me(), "DISPUTE", 2);
  const resolved = await support.post(
    `/api/v1/admin/orders/${orderId}/quality-case`,
    {
      resolution: "OWNER_RESPONSIBLE",
      waiveCleaningFen: true,
      rationale: "实到尺寸与页面标注相差 8cm，属于披露不实，清洗费应由衣主承担。",
      evidenceAssetIds: evidence,
    },
    { csrf: await support.me() },
  );
  assert.equal(resolved.status, 200, JSON.stringify(resolved.body));
  assert.equal(resolved.body.data.refundFen, 12800);

  const refund = await h.sql(`SELECT total_fen, state FROM refunds WHERE order_id=$1 AND reason_code='QUALITY_WAIVED'`, [orderId]);
  assert.equal(refund.rows.length, 1);
  assert.equal(Number(refund.rows[0].total_fen), 12800);

  // 之后再批准清洗凭证 → 409，不能再分配清洗费给衣主。
  const approve = await reviewer.post(
    `/api/v1/admin/cleaning-records/${submitted.body.data.cleaningRecordId}/review`,
    { decision: "APPROVE", approvedFen: 12000 },
    { csrf: await reviewer.me() },
  );
  assert.equal(approve.status, 409, JSON.stringify(approve.body));
  const allocations = await h.sql(
    `SELECT count(*)::text AS n FROM fund_allocations fa JOIN fund_components fc ON fc.id=fa.component_id
     WHERE fc.component_type='CLEANING' AND fc.payment_id=(SELECT id FROM payments WHERE order_id=$1) AND fa.kind='CLEANING_SETTLEMENT'`,
    [orderId],
  );
  assert.equal(Number(allocations.rows[0].n), 0, "免收后不能再有清洗结算分配");
});

it("AC-084 遗失终止履约：实物 RETIRED、订单完成、未来订单不自动恢复", async () => {
  const dress = await publishDress("遗失礼服");
  const borrower = await borrowerWithAddress("遗失借用者");
  const { orderId } = await paidOrder(dress, borrower);
  await dispatchByOwner(dress, orderId);
  await receiveByBorrower(borrower, orderId);

  const evidence = await upload(support, await support.me(), "DISPUTE", 2);
  const terminated = await support.post(
    `/api/v1/admin/orders/${orderId}/terminate-fulfillment`,
    { reason: "承运商与双方确认礼服在归还途中遗失，无法继续履约。", evidenceAssetIds: evidence, retireDress: true },
    { csrf: await support.me() },
  );
  assert.equal(terminated.status, 200, JSON.stringify(terminated.body));

  const rows = await h.sql(
    `SELECT o.state, d.physical_state FROM orders o JOIN dresses d ON d.id=o.dress_id WHERE o.id=$1`,
    [orderId],
  );
  assert.equal(rows.rows[0].state, "COMPLETED");
  assert.equal(rows.rows[0].physical_state, "RETIRED");
  // 事件存在，证据可追溯。
  const event = await h.sql(`SELECT 1 FROM order_events WHERE order_id=$1 AND event_type='FULFILLMENT_TERMINATED'`, [orderId]);
  assert.equal(event.rows.length, 1);
});

it("AC-094 不相关用户不能读取争议证据与图片；证据只对参与者开放", async () => {
  const dress = await publishDress("隐私争议礼服");
  const borrower = await borrowerWithAddress("隐私争议借用者");
  const outsider = h.client();
  await outsider.login(h.phone(), "无关路人");
  const outsiderCsrf = await outsider.me();
  const { orderId } = await orderAtInspection(dress, borrower);
  await claimAtInspection(dress, orderId, 5000, 2);
  const view = await currentDispute(dress.client, orderId);

  const forbidden = await outsider.get(`/api/v1/orders/${orderId}/dispute`);
  assert.equal(forbidden.status, 404, "不相关用户不能读取争议");
  assert.equal(forbidden.body.error.code, "RESOURCE_NOT_FOUND");
  void outsiderCsrf;

  // 借用者能看争议，但拿不到衣主证据的资产 ID → 也无法直接下载。
  const borrowerView = await currentDispute(borrower.client, orderId);
  const ownerEvidence = borrowerView.evidence.find((item) => item.submittedByRole === "OWNER")!;
  assert.equal(ownerEvidence.assetIds.length, 0);
  assert.equal(ownerEvidence.statement, null);
  assert.equal(ownerEvidence.assetCount, 2);

  // 衣主自己上传的证据仍然可读（图片服务只对作者放行）。
  const ownerView = await currentDispute(dress.client, orderId);
  const ownEvidence = ownerView.evidence.find((item) => item.submittedByRole === "OWNER")!;
  assert.equal(ownEvidence.assetIds.length, 2);
  const file = await dress.client.get(`/api/v1/uploads/${ownEvidence.assetIds[0]}/file`);
  assert.equal(file.status, 200);
  const denied = await borrower.client.get(`/api/v1/uploads/${ownEvidence.assetIds[0]}/file`);
  assert.equal(denied.status, 404, "对方证据的原图不对借用者开放");

  // 客服可在后台队列看到争议摘要（不含图片内容）。
  const queue = await support.get("/api/v1/admin/disputes");
  assert.equal(queue.status, 200, JSON.stringify(queue.body));
  assert.ok(queue.body.data.items.some((item: { id: string }) => item.id === view.dispute!.id));
});

it("AC-095 争议未决时实物已清洗恢复：订单可完成，争议状态独立保留", async () => {
  const dress = await publishDress("争议恢复礼服");
  const borrower = await borrowerWithAddress("争议恢复借用者");
  const { orderId } = await orderAtInspection(dress, borrower);
  await claimAtInspection(dress, orderId, 5000, 2);
  const view = await currentDispute(dress.client, orderId);
  assert.equal(view.dispute!.state, "OPEN");

  // 衣主完成清洗并标记可借：履约完成，但争议仍在独立轴上。
  const cleaningAssets = await upload(dress.client, dress.csrf, "CLEANING", 1);
  const current = await getOrder(dress.client, orderId);
  const submitted = await dress.client.post(
    `/api/v1/orders/${orderId}/cleaning`,
    {
      expectedVersion: current.version,
      merchantName: "西湖干洗店",
      serviceDate: "2027-03-20",
      actualFen: 8000,
      invoiceAssetIds: cleaningAssets,
    },
    { csrf: dress.csrf },
  );
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  const approved = await reviewer.post(
    `/api/v1/admin/cleaning-records/${submitted.body.data.cleaningRecordId}/review`,
    { decision: "APPROVE", approvedFen: 8000 },
    { csrf: await reviewer.me() },
  );
  assert.equal(approved.status, 200, JSON.stringify(approved.body));

  const beforeReady = await getOrder(dress.client, orderId);
  const ready = await dress.client.post(
    `/api/v1/orders/${orderId}/cleaning-ready`,
    { expectedVersion: beforeReady.version, hygieneConfirmed: true, structureConfirmed: true },
    { csrf: dress.csrf },
  );
  assert.equal(ready.status, 200, JSON.stringify(ready.body));
  const after = await h.sql(
    `SELECT o.state, d.physical_state, (SELECT state FROM disputes WHERE id=$2) AS dispute_state
     FROM orders o JOIN dresses d ON d.id=o.dress_id WHERE o.id=$1`,
    [orderId, view.dispute!.id],
  );
  assert.equal(after.rows[0].state, "COMPLETED");
  assert.equal(after.rows[0].physical_state, "READY");
  assert.equal(after.rows[0].dispute_state, "OPEN", "争议不能因为订单完成就被抹掉");
  // 争议仍未结，资金不能假装结清。
  const closed = await h.sql(`SELECT financially_closed_at FROM orders WHERE id=$1`, [orderId]);
  assert.equal(closed.rows[0].financially_closed_at, null);
});

it("AC-088 客服判定不支持主张：记录依据、释放保留并退剩余押金", async () => {
  const dress = await publishDress("不支持礼服");
  const borrower = await borrowerWithAddress("不支持借用者");
  const { orderId } = await orderAtInspection(dress, borrower);
  await claimAtInspection(dress, orderId, 5000, 2);
  const view = await currentDispute(dress.client, orderId);

  const resolved = await support.post(
    `/api/v1/admin/disputes/${view.dispute!.id}/resolve`,
    {
      decision: "REJECT_CLAIM",
      rationale: "对比出库照片，勾丝属于正常穿着损耗，且清洗已覆盖相关处理费用。",
      normalWearOrCleaningCovered: true,
    },
    { csrf: await support.me() },
  );
  assert.equal(resolved.status, 200, JSON.stringify(resolved.body));
  assert.equal(resolved.body.data.decision, "REJECT_CLAIM");

  const after = await h.sql(`SELECT state, reserved_deposit_fen, resolution FROM disputes WHERE id=$1`, [view.dispute!.id]);
  assert.equal(after.rows[0].state, "RESOLVED");
  assert.equal(Number(after.rows[0].reserved_deposit_fen), 0);
  // 释放的 50 元退回借用者，累计 20000。
  const refund = await h.sql(
    `SELECT COALESCE(sum(total_fen),0)::text AS total FROM refunds WHERE order_id=$1 AND reason_code IN ('DISPUTE_UNCONTESTED_DEPOSIT','DISPUTE_RELEASED') AND state IN ('REQUESTED','PROCESSING','SUCCEEDED')`,
    [orderId],
  );
  assert.equal(Number(refund.rows[0].total), 20000);
  // 审计记录了判定依据。
  const audit = await h.sql(`SELECT reason FROM audit_logs WHERE action='DISPUTE_REJECTED' AND resource_id=$1`, [view.dispute!.id]);
  assert.equal(audit.rows.length, 1);
  assert.ok(String(audit.rows[0].reason).includes("正常穿着损耗"));
});

it("AC-089b 部分接受形成新版本：不当作接受，需要对方再确认", async () => {
  const dress = await publishDress("部分接受礼服");
  const borrower = await borrowerWithAddress("部分接受借用者");
  const { orderId } = await orderAtInspection(dress, borrower);
  await claimAtInspection(dress, orderId, 5000, 2);
  const view = await currentDispute(dress.client, orderId);
  const disputeId = view.dispute!.id;

  await dress.client.post(
    `/api/v1/disputes/${disputeId}/proposals`,
    { compensationFen: 5000, refundFen: 0, rationale: "修补报价 50 元，按此赔付。", proposedByRole: "OWNER" },
    { csrf: dress.csrf },
  );
  const partial = await borrower.client.post(
    `/api/v1/disputes/${disputeId}/proposals/1/accept`,
    { proposalVersion: 1, role: "BORROWER", acceptedCompensationFen: 2000, acceptedRefundFen: 3000, note: "只同意承担 20 元。" },
    { csrf: borrower.csrf },
  );
  assert.equal(partial.status, 200, JSON.stringify(partial.body));
  assert.equal(partial.body.data.accepted, false);
  assert.equal(partial.body.data.partial, true);
  assert.equal(partial.body.data.newVersion, 2);

  const latest = await currentDispute(dress.client, orderId);
  const v2 = latest.proposals.find((p) => p.version === 2)!;
  assert.equal(v2.compensationFen, 2000);
  assert.equal(v2.refundFen, 3000);
  assert.equal(v2.ownerAcceptedAt, null, "新版本需要对方重新确认");
  // 没有产生赔付。
  const none = await h.sql(`SELECT count(*)::text AS n FROM fund_allocations WHERE business_ref=$1`, [`compensation:${disputeId}`]);
  assert.equal(Number(none.rows[0].n), 0);
});

it("争议与资金结清：方案落地后赔付进入 BLOCKED 运营队列，不假装已打款", async () => {
  const dress = await publishDress("结清礼服");
  const borrower = await borrowerWithAddress("结清借用者");
  const { orderId } = await orderAtInspection(dress, borrower);
  await claimAtInspection(dress, orderId, 5000, 2);
  const view = await currentDispute(dress.client, orderId);
  const disputeId = view.dispute!.id;

  await dress.client.post(
    `/api/v1/disputes/${disputeId}/proposals`,
    { compensationFen: 5000, refundFen: 0, rationale: "按 50 元赔付，双方一次性结清。", proposedByRole: "OWNER" },
    { csrf: dress.csrf },
  );
  await dress.client.post(`/api/v1/disputes/${disputeId}/proposals/1/accept`, { proposalVersion: 1, role: "OWNER" }, { csrf: dress.csrf });
  const final = await borrower.client.post(
    `/api/v1/disputes/${disputeId}/proposals/1/accept`,
    { proposalVersion: 1, role: "BORROWER" },
    { csrf: borrower.csrf },
  );
  assert.equal(final.status, 200, JSON.stringify(final.body));
  assert.equal(final.body.data.bothAccepted, true);

  const settlement = await h.sql(
    `SELECT state FROM settlements WHERE order_id=$1 AND type='COMPENSATION'`,
    [orderId],
  );
  assert.equal(settlement.rows.length, 1);
  assert.equal(settlement.rows[0].state, "BLOCKED", "渠道收款人资格未认证时不虚构成功");
  const caseRow = await h.sql(`SELECT state FROM operational_cases WHERE type='COMPENSATION_PAYOUT' AND resource_id=$1`, [
    (await h.sql(`SELECT id FROM fund_allocations WHERE business_ref=$1`, [`compensation:${disputeId}`])).rows[0].id,
  ]);
  assert.equal(caseRow.rows.length, 1);
});
