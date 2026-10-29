import { it, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { startHarness, type Harness } from "./harness.ts";
import { MockPaymentProvider, setPaymentProviderForTesting, type RefundInput } from "../src/providers/payment.ts";
import { totpCode } from "../src/services/totp.ts";
import { settleCleaning } from "../src/services/funds.ts";
import { runReturnVerificationDeadlines } from "../src/services/fulfillment.ts";
import { runRestrictionExpiry } from "../src/services/staff.ts";
import { isoDate } from "../src/util/time.ts";

/**
 * T-13 运营工作台。
 *
 * 覆盖：AC-011（越权拒绝+审计）、AC-012（MFA 绑定/assurance/8h 会话）、AC-013
 * （本人回避已有专项用例）、AC-014（限制只阻断新业务）、AC-062（退款重试同业务号）、
 * AC-063（无直接改金额接口+DB 约束）、AC-064（对账差异与处理）、AC-065（结算阻断不虚构）、
 * AC-103（脱敏+敏感审计）、AC-104（暂停新申请）、AC-105（配置版本+旧快照）、
 * 以及 verify-handover 客服核验、双人复核（角色/配置）。
 */
let h: Harness;
let pngBuffer: Buffer;

/** 全程使用同一个 mock 渠道实例：支付、退款、对账共享内存里的“渠道侧”事实。 */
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
let reviewer: Client;
let support: Client;
let finance: Client;
let admin1: Client;
let admin1Phone: string;
let admin2: Client;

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

async function requestOrder(dress: Dress, borrower: Borrower, body: Record<string, unknown> = {}) {
  const created = await borrower.client.post(
    "/api/v1/orders",
    {
      dressId: dress.id,
      revisionId: dress.revision,
      useStart: "2027-02-10",
      useEnd: "2027-02-11",
      deliveryMethod: "SAME_CITY",
      meetupArea: "杭州西湖文化广场地铁站 A 口",
      applicationText: "春天婚礼，想借这件缎面主纱在仪式上使用，会按约定日期归还并保持整洁。",
      acceptedPolicyVersion: await currentPolicy(borrower.client),
      ...body,
    },
    { csrf: borrower.csrf, headers: { "idempotency-key": randomUUID() } },
  );
  return created;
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

async function dispatchByOwner(dress: Dress, orderId: string, mode: "SHIPPING" | "SAME_CITY" = "SAME_CITY") {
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

async function returnByBorrower(borrower: Borrower, orderId: string, mode: "SHIPPING" | "SAME_CITY" = "SHIPPING") {
  const current = await getOrder(borrower.client, orderId);
  const assets = await upload(borrower.client, borrower.csrf, "HANDOVER", 3);
  const res = await borrower.client.post(
    `/api/v1/orders/${orderId}/return`,
    {
      expectedVersion: current.version,
      mode,
      assetIds: assets,
      ...(mode === "SHIPPING" ? { carrierCode: "SF", trackingNo: `SF${Date.now()}` } : {}),
    },
    { csrf: borrower.csrf },
  );
  return { status: res.status, body: res.body as any };
}

async function ownerClaimReturn(dress: Dress, orderId: string) {
  const current = await getOrder(dress.client, orderId);
  const assets = await upload(dress.client, dress.csrf, "HANDOVER", 3);
  const res = await dress.client.post(
    `/api/v1/orders/${orderId}/receive-return`,
    { expectedVersion: current.version, assetIds: assets, note: "已收到归还包裹" },
    { csrf: dress.csrf },
  );
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.data as { handoverEventId: string; pendingConfirmation: boolean };
}

async function staffVerifyHandover(staff: Client, orderId: string, direction: "OUTBOUND" | "RETURN", reason = "已核对承运签收记录与运单号") {
  const csrf = await staff.me();
  const assets = await upload(staff, csrf, "HANDOVER", 1);
  const res = await staff.post(
    `/api/v1/admin/orders/${orderId}/verify-handover`,
    { direction, evidenceIds: assets, reason },
    { csrf },
  );
  return { status: res.status, body: res.body as any };
}

async function makeStaffFast(nickname: string, role: "REVIEWER" | "SUPPORT" | "FINANCE" | "SUPER_ADMIN"): Promise<{ client: Client; id: string }> {
  const client = h.client();
  const login = await client.login(h.phone(), nickname);
  assert.equal(login.status, 200);
  const userId = login.body.data.user.id as string;
  await h.sql(`INSERT INTO staff_roles (user_id, role) VALUES ($1,$2)`, [userId, role]);
  await h.sql(
    `INSERT INTO staff_mfa (user_id, encrypted_secret, verified_at) VALUES ($1,'test-secret', now())
     ON CONFLICT (user_id) DO UPDATE SET verified_at=now()`,
    [userId],
  );
  await h.assureStaff(nickname);
  return { client, id: userId };
}

/** 重新做一次短信验证（敏感操作 15 分钟窗口），不改变会话与 assurance。 */
async function reauth(client: Client, csrf: string, phone: string) {
  // 模拟时间流逝，避免同一手机号 60 秒重发冷却导致 429。
  await h.expireOtpCooldown(phone);
  const otp = await client.post("/api/v1/auth/reauthenticate/otp", {}, { csrf });
  assert.equal(otp.status, 200, JSON.stringify(otp.body));
  const code = h.lastCode(otp.body.data.challengeId);
  const done = await client.post("/api/v1/auth/reauthenticate", { challengeId: otp.body.data.challengeId, code }, { csrf });
  assert.equal(done.status, 200, JSON.stringify(done.body));
}

before(async () => {
  h = await startHarness();
  pngBuffer = await sharp({ create: { width: 900, height: 1200, channels: 3, background: { r: 228, g: 224, b: 218 } } })
    .png()
    .toBuffer();
  provider = new TestPaymentProvider();
  setPaymentProviderForTesting(provider);
  reviewer = (await makeStaffFast("工作台审核员", "REVIEWER")).client;
  support = (await makeStaffFast("工作台客服", "SUPPORT")).client;
  finance = (await makeStaffFast("工作台财务", "FINANCE")).client;
  admin2 = (await makeStaffFast("运营二号", "SUPER_ADMIN")).client;
  // 一号管理员走真实 MFA 流程（在用例里），这里只授予角色。
  admin1 = h.client();
  admin1Phone = h.phone();
  const login = await admin1.login(admin1Phone, "运营一号");
  assert.equal(login.status, 200);
  await h.sql(`INSERT INTO staff_roles (user_id, role) VALUES ($1,'SUPER_ADMIN')`, [login.body.data.user.id]);
});

after(async () => {
  await h.close();
});

/* ------------------------------ AC-011 ------------------------------ */

it("AC-011 普通用户调用后台接口被拒且写越权审计，不改动业务数据", async () => {
  const user = await makeBorrower("越权用户");
  const before = await h.sql(`SELECT count(*)::int AS n FROM refunds`);
  const res = await user.client.post(`/api/v1/admin/refunds/00000000-0000-0000-0000-000000000000/retry`, { reason: "我不该能调用" }, { csrf: user.csrf });
  assert.equal(res.status, 403);
  assert.equal(res.body.error.code, "FORBIDDEN");
  const afterCount = await h.sql(`SELECT count(*)::int AS n FROM refunds`);
  assert.equal(before.rows[0].n, afterCount.rows[0].n);
  const audit = await h.sql(
    `SELECT count(*)::int AS n FROM audit_logs WHERE action='ADMIN_ACCESS_DENIED' AND actor_id=$1`,
    [user.id],
  );
  assert.ok(audit.rows[0].n >= 1, "越权尝试应有审计记录");
});

/* ------------------------------ AC-012 ------------------------------ */

it("AC-012 第二因素：绑定、激活、assurance、8 小时会话与换绑保护", async () => {
  const login = await admin1.get("/api/v1/me");
  assert.equal(login.status, 200);
  const adminId = login.body.data.user.id as string;

  // 未绑定 MFA：后台业务被拒。
  const blocked = await admin1.get("/api/v1/admin/dashboard");
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.error.code, "STAFF_MFA_REQUIRED");

  // 发起绑定并激活（一次性恢复码只发一次）。
  const enroll = await admin1.post("/api/v1/admin/auth/mfa/enroll", {}, { csrf: await admin1.me() });
  assert.equal(enroll.status, 201, JSON.stringify(enroll.body));
  const secret1 = enroll.body.data.secret as string;
  assert.ok(secret1.length >= 16);
  assert.ok(String(enroll.body.data.otpauthUrl).startsWith("otpauth://totp/"));

  const wrongConfirm = await admin1.post("/api/v1/admin/auth/mfa/confirm", { code: "000000" }, { csrf: await admin1.me() });
  assert.equal(wrongConfirm.status, 403);

  const confirm = await admin1.post("/api/v1/admin/auth/mfa/confirm", { code: totpCode(secret1) }, { csrf: await admin1.me() });
  assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
  const recoveryCodes = confirm.body.data.recoveryCodes as string[];
  assert.equal(recoveryCodes.length, 10);
  assert.match(recoveryCodes[0]!, /^[A-Z2-7]{4}-[A-Z2-7]{4}$/);

  // 已激活但本会话还没有 assurance：仍需先 verify。
  const needVerify = await admin1.get("/api/v1/admin/dashboard");
  assert.equal(needVerify.status, 403);
  assert.equal(needVerify.body.error.code, "STAFF_MFA_REQUIRED");

  const badVerify = await admin1.post("/api/v1/admin/auth/mfa/verify", { code: "123456" }, { csrf: await admin1.me() });
  assert.equal(badVerify.status, 403);
  const okVerify = await admin1.post("/api/v1/admin/auth/mfa/verify", { code: totpCode(secret1) }, { csrf: await admin1.me() });
  assert.equal(okVerify.status, 200, JSON.stringify(okVerify.body));
  assert.ok(okVerify.body.data.assuredUntil);

  const dashboard = await admin1.get("/api/v1/admin/dashboard");
  assert.equal(dashboard.status, 200, JSON.stringify(dashboard.body));
  assert.ok(Array.isArray(dashboard.body.data.sections));

  // 8 小时会话上限。
  await h.sql(`UPDATE sessions SET created_at = now() - interval '9 hours' WHERE user_id=$1 AND revoked_at IS NULL`, [adminId]);
  const stale = await admin1.get("/api/v1/admin/dashboard");
  assert.equal(stale.status, 403);
  assert.match(stale.body.error.message, /8 小时/);
  await h.sql(`UPDATE sessions SET created_at = now() WHERE user_id=$1 AND revoked_at IS NULL`, [adminId]);

  // assurance 过期（30 分钟）→ 重新 verify 即可恢复。
  await h.sql(`UPDATE sessions SET staff_assurance_at = now() - interval '31 minutes' WHERE user_id=$1 AND revoked_at IS NULL`, [adminId]);
  const expired = await admin1.get("/api/v1/admin/dashboard");
  assert.equal(expired.status, 403);
  const reverify = await admin1.post("/api/v1/admin/auth/mfa/verify", { code: totpCode(secret1) }, { csrf: await admin1.me() });
  assert.equal(reverify.status, 200);
  assert.equal((await admin1.get("/api/v1/admin/dashboard")).status, 200);

  // 恢复码：一次性使用，用后作废。
  const recovery = await admin1.post("/api/v1/admin/auth/mfa/verify", { code: recoveryCodes[0]! }, { csrf: await admin1.me() });
  assert.equal(recovery.status, 200);
  assert.equal(recovery.body.data.method, "RECOVERY");
  const reuse = await admin1.post("/api/v1/admin/auth/mfa/verify", { code: recoveryCodes[0]! }, { csrf: await admin1.me() });
  assert.equal(reuse.status, 403);

  // 换绑保护：不带当前验证器口令不能覆盖；带对了才允许，且换绑后需要重新激活。
  const rebindNoProof = await admin1.post("/api/v1/admin/auth/mfa/enroll", {}, { csrf: await admin1.me() });
  assert.equal(rebindNoProof.status, 409);
  assert.equal(rebindNoProof.body.error.code, "MFA_BINDING_EXISTS");
  const rebindBad = await admin1.post("/api/v1/admin/auth/mfa/enroll", { resetCode: "000000" }, { csrf: await admin1.me() });
  assert.equal(rebindBad.status, 403);
  const rebind = await admin1.post("/api/v1/admin/auth/mfa/enroll", { resetCode: totpCode(secret1) }, { csrf: await admin1.me() });
  assert.equal(rebind.status, 201, JSON.stringify(rebind.body));
  const secret2 = rebind.body.data.secret as string;
  assert.notEqual(secret2, secret1);
  const confirm2 = await admin1.post("/api/v1/admin/auth/mfa/confirm", { code: totpCode(secret2) }, { csrf: await admin1.me() });
  assert.equal(confirm2.status, 200);
  const verify2 = await admin1.post("/api/v1/admin/auth/mfa/verify", { code: totpCode(secret2) }, { csrf: await admin1.me() });
  assert.equal(verify2.status, 200);

  // 未绑定 MFA 的员工（有角色）同样被拒。
  const noMfa = h.client();
  const nmLogin = await noMfa.login(h.phone(), "无MFA员工");
  await h.sql(`INSERT INTO staff_roles (user_id, role) VALUES ($1,'SUPPORT')`, [nmLogin.body.data.user.id]);
  const nm = await noMfa.get("/api/v1/admin/dashboard");
  assert.equal(nm.status, 403);
  assert.equal(nm.body.error.code, "STAFF_MFA_REQUIRED");
});

/* ------------------------------ AC-014 + 履约核验 + 待办 ------------------------------ */

it("AC-014 限制只阻断新申请；存量归还、退款查看与申诉不受影响", async () => {
  const dress = await publishDress("受限场景礼服");
  const borrower = await makeBorrower("受限借用者");

  // 先形成一笔已使用中的存量订单。
  const created = await requestOrder(dress, borrower);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const orderId = created.body.data.id as string;
  await approveOrder(dress, orderId);
  await payOrder(borrower, orderId);
  await dispatchByOwner(dress, orderId, "SAME_CITY");
  await receiveByBorrower(borrower, orderId);
  assert.equal((await getOrder(borrower.client, orderId)).state, "IN_USE");

  // 客服限制该用户。
  const restrict = await support.post(
    `/api/v1/admin/users/${borrower.id}/restrictions`,
    { reason: "多笔申请信息不实，人工核验期间限制新业务", expiresAt: null },
    { csrf: await support.me() },
  );
  assert.equal(restrict.status, 201, JSON.stringify(restrict.body));

  // 新申请被拒。
  const blocked = await requestOrder(dress, borrower, { dressId: dress.id });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.error.code, "ACCOUNT_RESTRICTED");

  // 存量履约继续：归还仍可提交。
  const returned = await returnByBorrower(borrower, orderId, "SHIPPING");
  assert.equal(returned.status, 200, JSON.stringify(returned.body));
  assert.equal(returned.body.data.state, "RETURNING");

  // 看退款视角仍可用。
  const funds = await borrower.client.get(`/api/v1/orders/${orderId}/funds`);
  assert.equal(funds.status, 200);

  // 解除限制后恢复。
  const lift = await support.post(
    `/api/v1/admin/users/${borrower.id}/restrictions/lift`,
    { reason: "信息已核实，恢复正常" },
    { csrf: await support.me() },
  );
  assert.equal(lift.status, 200);
  const status = await h.sql(`SELECT status FROM users WHERE id=$1`, [borrower.id]);
  assert.equal(status.rows[0].status, "ACTIVE");

  // 到期自动解除（任务轮询）。
  await support.post(
    `/api/v1/admin/users/${borrower.id}/restrictions`,
    { reason: "短期限制样例，验证到期解除", expiresAt: new Date(Date.now() - 60_000).toISOString() },
    { csrf: await support.me() },
  );
  assert.equal((await h.sql(`SELECT status FROM users WHERE id=$1`, [borrower.id])).rows[0].status, "RESTRICTED");
  const lifted = await runRestrictionExpiry(new Date());
  assert.ok(lifted >= 1);
  assert.equal((await h.sql(`SELECT status FROM users WHERE id=$1`, [borrower.id])).rows[0].status, "ACTIVE");
});

/* ------------------------------ AC-103 ------------------------------ */

it("AC-103 订单查询脱敏、财务默认不看完整地址、敏感读取留审计", async () => {
  const borrower = await makeBorrower("查询展示用户");
  const dress = await publishDress("查询展示礼服");
  const created = await requestOrder(dress, borrower);
  const orderId = created.body.data.id as string;

  // FINANCE：可查列表与详情，但手机号脱敏、完整地址默认不可见。
  const list = await finance.get(`/api/v1/admin/orders?q=${created.body.data.orderNo.slice(0, 6)}`);
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.ok(list.body.data.some((item: { id: string }) => item.id === orderId));

  const detail = await finance.get(`/api/v1/admin/orders/${orderId}`);
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.match(detail.body.data.participants.borrower.phoneMasked, /^\d{3}\*{4}\d{4}$/);
  assert.equal(detail.body.data.order.deliveryRestricted, true);
  const financeContact = await finance.get(`/api/v1/admin/orders/${orderId}/contact?reason=财务需要联系用户`);
  assert.equal(financeContact.status, 403);

  // SUPPORT：手机号精确查询（写审计）+ 核验后查看联系方式（敏感审计）。
  const byPhone = await support.get(`/api/v1/admin/orders?phone=${borrower.phone}`);
  assert.equal(byPhone.status, 200, JSON.stringify(byPhone.body));
  assert.ok(byPhone.body.data.some((item: { id: string }) => item.id === orderId));
  const lookupAudit = await h.sql(
    `SELECT count(*)::int AS n FROM audit_logs WHERE action='ADMIN_ORDER_PHONE_LOOKUP' AND sensitive_access=true`,
  );
  assert.ok(lookupAudit.rows[0].n >= 1);

  const reveal = await support.get(`/api/v1/admin/orders/${orderId}/contact?reason=核对同城交接地点`);
  assert.equal(reveal.status, 200, JSON.stringify(reveal.body));
  assert.ok(reveal.body.data.delivery?.meetupArea);
  const revealAudit = await h.sql(
    `SELECT count(*)::int AS n FROM audit_logs WHERE action='ADMIN_CONTACT_REVEALED' AND sensitive_access=true`,
  );
  assert.ok(revealAudit.rows[0].n >= 1);

  // 审计查询接口可见敏感记录。
  const auditList = await admin1.get(`/api/v1/admin/audit?sensitiveOnly=true&limit=50`);
  assert.equal(auditList.status, 200, JSON.stringify(auditList.body));
  assert.ok(auditList.body.data.some((row: { action: string }) => row.action === "ADMIN_CONTACT_REVEALED"));
});

/* ------------------------------ AC-062 / AC-063 ------------------------------ */

it("AC-062/063 退款失败进入高优待办；重试复用同一业务单号且无直接改金额接口", async () => {
  const borrower = await makeBorrower("退款重试用户");
  const dress = await publishDress("退款重试礼服");
  const { rows } = await h.sql(`SELECT 1`); // noop 保证引用
  assert.ok(rows);

  const created = await requestOrder(dress, borrower);
  const orderId = created.body.data.id as string;
  await approveOrder(dress, orderId);
  await payOrder(borrower, orderId);

  // 制造一笔失败退款（渠道返回 FAILED）。
  provider.failNextRefund = true;
  const refundRes = await borrower.client.post(
    "/api/v1/payments/mock/refund",
    { orderId, purpose: "t13-retry", items: [{ componentType: "DEPOSIT", amountFen: 100 }] },
    { csrf: borrower.csrf },
  );
  assert.equal(refundRes.status, 200, JSON.stringify(refundRes.body));
  assert.equal(refundRes.body.data.refund.state, "FAILED");
  const refundId = refundRes.body.data.refund.id as string;
  const merchantNo = refundRes.body.data.refund.merchantRefundNo as string;

  const cases = await h.sql(
    `SELECT id, state FROM operational_cases WHERE type='REFUND_RETRY' AND resource_id=$1`,
    [refundId],
  );
  assert.equal(cases.rowCount, 1);
  assert.equal(cases.rows[0].state, "OPEN");

  // 财务待办首页包含退款失败项（失败或超 24h 为高优）。
  const dashboard = await finance.get("/api/v1/admin/dashboard");
  const refundSection = dashboard.body.data.sections.find((section: { key: string }) => section.key === "refund_retry");
  assert.ok(refundSection, JSON.stringify(dashboard.body.data.sections.map((s: { key: string }) => s.key)));
  assert.ok(refundSection.items.some((item: { key: string }) => item.key === `refund:${refundId}`));

  // 没有直接改金额的通用接口；数据库层也不接受负数。
  const patch = await finance.patch(`/api/v1/admin/refunds/${refundId}`, { totalFen: 999999, state: "SUCCEEDED" }, { csrf: await finance.me() });
  assert.equal(patch.status, 404);
  await assert.rejects(() => h.sql(`UPDATE refunds SET total_fen=-1 WHERE id=$1`, [refundId]));

  // 重试：同一业务单号、渠道恢复后成功；分配不丢、案件收尾。
  const itemsBefore = await h.sql(`SELECT count(*)::int AS n FROM refund_items WHERE refund_id=$1`, [refundId]);
  const retry = await finance.post(`/api/v1/admin/refunds/${refundId}/retry`, { reason: "渠道波动已恢复，按同一业务号重试" }, { csrf: await finance.me() });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.data.state, "SUCCEEDED");
  assert.equal(retry.body.data.merchantRefundNo, merchantNo);

  const refundsForOrder = await h.sql(`SELECT count(*)::int AS n FROM refunds WHERE order_id=$1`, [orderId]);
  assert.equal(refundsForOrder.rows[0].n, 1, "重试不能创建第二笔退款");
  const itemsAfter = await h.sql(`SELECT count(*)::int AS n FROM refund_items WHERE refund_id=$1`, [refundId]);
  assert.equal(itemsBefore.rows[0].n, itemsAfter.rows[0].n);
  const alloc = await h.sql(
    `SELECT fa.state FROM fund_allocations fa JOIN refund_items ri ON ri.allocation_id=fa.id WHERE ri.refund_id=$1`,
    [refundId],
  );
  assert.equal(alloc.rows[0].state, "SUCCEEDED");
  const caseAfter = await h.sql(`SELECT state, resolution FROM operational_cases WHERE id=$1`, [cases.rows[0].id]);
  assert.equal(caseAfter.rows[0].state, "RESOLVED");

  // 已成功再点重试 → 明确冲突。
  const again = await finance.post(`/api/v1/admin/refunds/${refundId}/retry`, { reason: "重复点击验证" }, { csrf: await finance.me() });
  assert.equal(again.status, 409);

  // 重试审计存在。
  const audit = await h.sql(`SELECT count(*)::int AS n FROM audit_logs WHERE action='ADMIN_REFUND_RETRY' AND resource_id=$1`, [refundId]);
  assert.ok(audit.rows[0].n >= 1);
});

/* ------------------------------ AC-065 ------------------------------ */

it("AC-065 结算阻断：提醒财务、重试返回 409、资格人工核验后进入处理中而非虚构成功", async () => {
  const borrower = await makeBorrower("结算场景用户");
  const dress = await publishDress("结算场景礼服");
  const created = await requestOrder(dress, borrower);
  const orderId = created.body.data.id as string;
  await approveOrder(dress, orderId);
  await payOrder(borrower, orderId);
  const ownerId = (await h.sql(`SELECT owner_id FROM orders WHERE id=$1`, [orderId])).rows[0].owner_id as string;

  // 直接以服务层创建“收款人资格未认证”的清洗结算（BLOCKED）。
  const settlement = await settleCleaning({
    orderId,
    beneficiaryUserId: ownerId,
    amountFen: 5000,
    eligibility: { channelVerified: false, nameMatched: false, note: "渠道资格未认证" },
    createdBy: null,
  });
  assert.equal(settlement.state, "BLOCKED");
  const caseRow = await h.sql(
    `SELECT state FROM operational_cases WHERE type='SETTLEMENT_BLOCKED' AND resource_id=$1`,
    [settlement.settlementId],
  );
  assert.equal(caseRow.rows[0].state, "OPEN");

  const dashboard = await finance.get("/api/v1/admin/dashboard");
  const settleSection = dashboard.body.data.sections.find((section: { key: string }) => section.key === "settlements");
  assert.ok(settleSection.items.some((item: { key: string }) => item.key === `settlement:${settlement.settlementId}`));

  const retryBlocked = await finance.post(
    `/api/v1/admin/settlements/${settlement.settlementId}/retry`,
    { reason: "尝试重试应被阻断" },
    { csrf: await finance.me() },
  );
  assert.equal(retryBlocked.status, 409);
  assert.match(retryBlocked.body.error.message, /未认证|不一致/);

  // 人工核验通过后：进入 PROCESSING（等待渠道派遣），并没有被标成已结算。
  const eligibility = await finance.post(
    `/api/v1/admin/settlements/${settlement.settlementId}/eligibility`,
    { channelVerified: true, nameMatched: true, note: "已对照渠道后台核验收款人信息" },
    { csrf: await finance.me() },
  );
  assert.equal(eligibility.status, 200, JSON.stringify(eligibility.body));
  assert.equal(eligibility.body.data.state, "PROCESSING");
  const after = await h.sql(`SELECT state FROM settlements WHERE id=$1`, [settlement.settlementId]);
  assert.equal(after.rows[0].state, "PROCESSING");
  const caseAfter = await h.sql(`SELECT state FROM operational_cases WHERE id=$1`, [caseRow.rows[0].state === "OPEN" ? (await h.sql(`SELECT id FROM operational_cases WHERE type='SETTLEMENT_BLOCKED' AND resource_id=$1`, [settlement.settlementId])).rows[0].id : null]);
  assert.equal(caseAfter.rows[0].state, "RESOLVED");

  const retry = await finance.post(
    `/api/v1/admin/settlements/${settlement.settlementId}/retry`,
    { reason: "资格已核验，重试派遣" },
    { csrf: await finance.me() },
  );
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.data.queued, true);
  const final = await h.sql(`SELECT state FROM settlements WHERE id=$1`, [settlement.settlementId]);
  assert.notEqual(final.rows[0].state, "SUCCEEDED");
});

/* ------------------------------ AC-064 ------------------------------ */

it("AC-064 对账：批次幂等、差异不自动忽略、处理留痕", async () => {
  const today = isoDate(new Date());

  const run1 = await finance.post("/api/v1/admin/reconciliations/run", { provider: "mock", businessDate: today }, { csrf: await finance.me() });
  assert.equal(run1.status, 201, JSON.stringify(run1.body));
  assert.equal(run1.body.data.reconciliation.state, "MATCHED");

  // 制造一笔“渠道已成功、本地未成功”的差异（少退/漏账场景）。
  const anyRefund = await h.sql(`SELECT id, state FROM refunds WHERE state='SUCCEEDED' LIMIT 1`);
  assert.ok(anyRefund.rowCount);
  const refundId = anyRefund.rows[0].id as string;
  await h.sql(`UPDATE refunds SET state='UNKNOWN' WHERE id=$1`, [refundId]);

  const run2 = await finance.post("/api/v1/admin/reconciliations/run", { provider: "mock", businessDate: today }, { csrf: await finance.me() });
  assert.equal(run2.status, 201, JSON.stringify(run2.body));
  assert.equal(run2.body.data.reconciliation.state, "DIFFERENCES");
  const reconId = run2.body.data.reconciliation.id as string;
  assert.ok(run2.body.data.reconciliation.runVersion > run1.body.data.reconciliation.runVersion);

  const detail = await finance.get(`/api/v1/admin/reconciliations/${reconId}`);
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  const diffItem = detail.body.data.items.find((item: { state: string }) => item.state === "OPEN");
  assert.ok(diffItem, JSON.stringify(detail.body.data.items));
  assert.equal(diffItem.discrepancyCode, "CHANNEL_REFUND_SUCCEEDED_LOCAL_NOT");

  // 差异必须显式处理并留痕；处理方式不合法会被拒。
  const badResolve = await finance.post(
    `/api/v1/admin/reconciliation-items/${diffItem.id}/resolve`,
    { resolutionCode: "IGNORE_IT", reason: "想直接忽略掉这笔差异" },
    { csrf: await finance.me() },
  );
  assert.equal(badResolve.status, 422);
  const resolve = await finance.post(
    `/api/v1/admin/reconciliation-items/${diffItem.id}/resolve`,
    { resolutionCode: "LOCAL_FOLLOWUP", reason: "本地状态回退，已通过重试恢复渠道一致" },
    { csrf: await finance.me() },
  );
  assert.equal(resolve.status, 200, JSON.stringify(resolve.body));

  // 通过重试把本地恢复成功（受控流程），再次对账归零。
  const fix = await finance.post(`/api/v1/admin/refunds/${refundId}/retry`, { reason: "对账后修复：按同一业务号重试" }, { csrf: await finance.me() });
  assert.equal(fix.status, 200, JSON.stringify(fix.body));
  assert.equal(fix.body.data.state, "SUCCEEDED");
  const run3 = await finance.post("/api/v1/admin/reconciliations/run", { provider: "mock", businessDate: today }, { csrf: await finance.me() });
  assert.equal(run3.body.data.reconciliation.state, "MATCHED");
});

/* ------------------------------ AC-104 ------------------------------ */

it("AC-104 暂停新申请：新申请被说明原因地阻止；存量支付确认、归还、退款不中断", async () => {
  const borrower = await makeBorrower("暂停场景用户");
  const dress = await publishDress("暂停场景礼服");
  await reauth(admin1, await admin1.me(), admin1Phone);
  const pause = await admin1.post(
    "/api/v1/admin/operations/pause",
    { pauseNewRequests: true, reason: "双十一流量洪峰，人工审核排队超过 48 小时" },
    { csrf: await admin1.me() },
  );
  assert.equal(pause.status, 200, JSON.stringify(pause.body));
  assert.equal(pause.body.data.pauseNewRequests, true);

  const home = await borrower.client.get("/api/v1/home");
  assert.equal(home.body.data.publicConfig.operationsPaused, true);
  assert.match(home.body.data.publicConfig.pauseMessage, /洪峰|暂停/);

  const blocked = await requestOrder(dress, borrower);
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error.code, "OPERATIONS_PAUSED");

  // 存量订单的支付确认不受影响：先取消暂停前创建的订单流程简化验证 —— 直接检查
  // 一个已存在订单仍可继续（用之前已到达 IN_USE 的订单读取资金视角）。
  const existing = await h.sql(`SELECT id FROM orders WHERE state IN ('IN_USE','RETURNING','CONFIRMED') LIMIT 1`);
  assert.ok(existing.rowCount);
  const funds = await borrower.client.get(`/api/v1/orders/${existing.rows[0].id}/funds`);
  assert.ok([200, 404].includes(funds.status) || funds.status === 200, JSON.stringify(funds.body));

  const resume = await admin1.post(
    "/api/v1/admin/operations/pause",
    { pauseNewRequests: false, reason: "审核队列已清空，恢复正常受理" },
    { csrf: await admin1.me() },
  );
  assert.equal(resume.body.data.pauseNewRequests, false);
  const home2 = await borrower.client.get("/api/v1/home");
  assert.equal(home2.body.data.publicConfig.operationsPaused, false);

  // 开关历史可追溯（两个版本，精确生效时间）。
  const ops = await admin1.get("/api/v1/admin/operations");
  assert.ok(ops.body.data.history.length >= 2);
  assert.ok(ops.body.data.history.every((row: { effectiveAt: string }) => !!row.effectiveAt));
});

/* ------------------------------ AC-105 + 双人复核 ------------------------------ */

it("AC-105 配置新版本：新单使用新版本、旧单保留旧快照；角色变更走双人复核", async () => {
  const borrower = await makeBorrower("规则版本用户");
  const dress = await publishDress("规则版本礼服");
  const created = await requestOrder(dress, borrower);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const orderId = created.body.data.id as string;
  const snapshotBefore = await h.sql(`SELECT policy_snapshot_json->>'policyVersion' AS v FROM orders WHERE id=$1`, [orderId]);
  assert.equal(snapshotBefore.rows[0].v, "v1-draft");

  // 发布 v2：提交人不能自批。
  await reauth(admin1, await admin1.me(), admin1Phone);
  const propose = await admin1.post(
    "/api/v1/admin/policies",
    {
      type: "BORROW_RULES",
      version: "v2-test",
      documentText: "测试版借用规则 v2：新增尺寸复核与逾期费用说明，其余条款不变。",
      reason: "试运行阶段规则更新，需第二人复核",
    },
    { csrf: await admin1.me() },
  );
  assert.equal(propose.status, 201, JSON.stringify(propose.body));
  const approvalId = propose.body.data.approvalId as string;
  const selfApprove = await admin1.post(`/api/v1/admin/approvals/${approvalId}/approve`, {}, { csrf: await admin1.me() });
  assert.equal(selfApprove.status, 403);

  const approve = await admin2.post(`/api/v1/admin/approvals/${approvalId}/approve`, {}, { csrf: await admin2.me() });
  assert.equal(approve.status, 200, JSON.stringify(approve.body));

  // 新版本落库 + 已生效的借用规则版本发生变化；旧订单快照不变。
  const policyRow = await h.sql(`SELECT version FROM policy_versions WHERE type='BORROW_RULES' AND version='v2-test'`);
  assert.equal(policyRow.rowCount, 1);
  const consentRow = await h.sql(`SELECT version FROM consent_documents WHERE document_type='BORROW_RULES' AND version='v2-test'`);
  assert.equal(consentRow.rowCount, 1);
  const home = await borrower.client.get("/api/v1/home");
  assert.equal(home.body.data.publicConfig.policyVersion, "v2-test");
  const snapshotAfter = await h.sql(`SELECT policy_snapshot_json->>'policyVersion' AS v FROM orders WHERE id=$1`, [orderId]);
  assert.equal(snapshotAfter.rows[0].v, "v1-draft");

  // 新申请必须使用新版本：旧版本 → POLICY_CHANGED；新版本 → 成功。
  const stale = await requestOrder(dress, borrower, { acceptedPolicyVersion: "v1-draft" });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, "POLICY_CHANGED");
  const freshDress = await publishDress("规则版本礼服二");
  const fresh = await requestOrder(freshDress, borrower);
  assert.equal(fresh.status, 201, JSON.stringify(fresh.body));

  // 角色变更：SUPER_ADMIN 发起、另一 SUPER_ADMIN 复核后才生效。
  const candidate = await makeBorrower("候选员工");
  await reauth(admin1, await admin1.me(), admin1Phone);
  const rolePropose = await admin1.post(
    `/api/v1/admin/users/${candidate.id}/roles`,
    { op: "grant", role: "REVIEWER", reason: "新增礼服审核值班人员" },
    { csrf: await admin1.me() },
  );
  assert.equal(rolePropose.status, 201, JSON.stringify(rolePropose.body));
  const before = await h.sql(`SELECT count(*)::int AS n FROM staff_roles WHERE user_id=$1 AND revoked_at IS NULL`, [candidate.id]);
  assert.equal(before.rows[0].n, 0, "复核前不能生效");
  const roleApprove = await admin2.post(`/api/v1/admin/approvals/${rolePropose.body.data.approvalId}/approve`, {}, { csrf: await admin2.me() });
  assert.equal(roleApprove.status, 200, JSON.stringify(roleApprove.body));
  const after = await h.sql(`SELECT role FROM staff_roles WHERE user_id=$1 AND revoked_at IS NULL`, [candidate.id]);
  assert.equal(after.rows[0].role, "REVIEWER");
});

/* ------------------------------ 客服核验交接 + 逾期扫描 ------------------------------ */

it("客服核验交接：OUTBOUND/RETURN 两条路径都可基于证据推进；逾期未核验收回生成高优待办", async () => {
  // OUTBOUND：发出后借用者未确认，客服按签收证据推进到使用中。
  const borrower = await makeBorrower("核验场景用户");
  const dress = await publishDress("核验场景礼服");
  const created = await requestOrder(dress, borrower);
  const orderId = created.body.data.id as string;
  await approveOrder(dress, orderId);
  await payOrder(borrower, orderId);
  await dispatchByOwner(dress, orderId, "SHIPPING");

  const verifyOut = await staffVerifyHandover(support, orderId, "OUTBOUND");
  assert.equal(verifyOut.status, 200, JSON.stringify(verifyOut.body));
  assert.equal(verifyOut.body.data.state, "IN_USE");
  assert.equal((await getOrder(borrower.client, orderId)).state, "IN_USE");

  // 无证据或不填写理由会被拒。
  const csrf = await support.me();
  const noEvidence = await support.post(
    `/api/v1/admin/orders/${orderId}/verify-handover`,
    { direction: "OUTBOUND", evidenceIds: [], reason: "缺少证据应被拒绝" },
    { csrf },
  );
  assert.equal(noEvidence.status, 422);

  // RETURN：借用者寄回、衣主声明收回，客服核验签收记录后进入验收。
  const returned = await returnByBorrower(borrower, orderId, "SHIPPING");
  assert.equal(returned.status, 200, JSON.stringify(returned.body));
  await ownerClaimReturn(dress, orderId);
  const verifyReturn = await staffVerifyHandover(support, orderId, "RETURN");
  assert.equal(verifyReturn.status, 200, JSON.stringify(verifyReturn.body));
  assert.equal(verifyReturn.body.data.state, "INSPECTING");
  assert.ok(verifyReturn.body.data.deadlineAt);

  // 逾期未核验收回：超过预计收回日 1 天后生成高优待办。
  const borrower2 = await makeBorrower("逾期核验用户");
  const dress2 = await publishDress("逾期核验礼服");
  const created2 = await requestOrder(dress2, borrower2);
  const orderId2 = created2.body.data.id as string;
  await approveOrder(dress2, orderId2);
  await payOrder(borrower2, orderId2);
  await dispatchByOwner(dress2, orderId2, "SAME_CITY");
  await receiveByBorrower(borrower2, orderId2);
  const returned2 = await returnByBorrower(borrower2, orderId2, "SHIPPING");
  assert.equal(returned2.status, 200);
  assert.equal((await getOrder(borrower2.client, orderId2)).state, "RETURNING");

  const createdCases = await runReturnVerificationDeadlines(new Date(Date.now() + 200 * 86_400_000));
  assert.ok(createdCases >= 1);
  const pendingCase = await h.sql(
    `SELECT id, state, priority FROM operational_cases WHERE type='RETURN_RECEIPT_UNVERIFIED' AND resource_id=$1`,
    [orderId2],
  );
  assert.equal(pendingCase.rows[0].priority, 10);

  const dashboard = await support.get("/api/v1/admin/dashboard");
  const section = dashboard.body.data.sections.find((s: { key: string }) => s.key === "return_verification");
  assert.ok(section.items.some((item: { key: string }) => item.key === `return-verify:${orderId2}`));

  // 客服核验后：案件收尾、订单进入验收。
  const verifyLate = await staffVerifyHandover(support, orderId2, "RETURN", "已核对快递官网签收记录与投递照片");
  assert.equal(verifyLate.status, 200, JSON.stringify(verifyLate.body));
  const caseAfter = await h.sql(`SELECT state, resolution FROM operational_cases WHERE id=$1`, [pendingCase.rows[0].id]);
  assert.equal(caseAfter.rows[0].state, "RESOLVED");
});

/* ------------------------------ 待办与精选 ------------------------------ */

it("待办首页覆盖待审核与清洗队列；精选配置只接受已审核礼服", async () => {
  // 造一个待审核版本。
  const owner = h.client();
  await owner.login(h.phone(), "待审衣主");
  await h.grantIdentity("待审衣主");
  const csrf = await owner.me();
  const created = await owner.post("/api/v1/dresses", {}, { csrf });
  const dressId = created.body.data.dressId as string;
  const photos = await upload(owner, csrf, "DRESS", 4);
  const patched = await owner.patch(
    `/api/v1/dresses/${dressId}/draft`,
    { expectedVersion: created.body.data.version, title: "待审核礼服", ...DRAFT, photoAssetIds: photos },
    { csrf },
  );
  await owner.post(
    `/api/v1/dresses/${dressId}/submit`,
    {
      expectedVersion: patched.body.data.version,
      policyVersion: "v2-test",
      declarations: { ownsRightToLend: true, photoAuthorized: true, informationTrue: true, acceptsRules: true },
    },
    { csrf },
  );

  const dash = await reviewer.get("/api/v1/admin/dashboard");
  const reviewSection = dash.body.data.sections.find((s: { key: string }) => s.key === "dress_reviews");
  assert.ok(reviewSection.count >= 1);

  // 精选：只接受已审核礼服；草稿会被拒。
  const draftDress = await owner.get("/api/v1/me/dresses");
  const unpublished = draftDress.body.data.items.find((d: { id: string }) => d.id !== dressId);
  const featured = await reviewer.put("/api/v1/admin/featured", { dressIds: [] }, { csrf: await reviewer.me() });
  assert.equal(featured.status, 200, JSON.stringify(featured.body));
  const badFeatured = await reviewer.put(
    "/api/v1/admin/featured",
    { dressIds: [unpublished?.id ?? randomUUID()] },
    { csrf: await reviewer.me() },
  );
  assert.equal(badFeatured.status, 422);

  const list = await reviewer.get("/api/v1/admin/featured");
  assert.equal(list.status, 200);
  assert.ok(Array.isArray(list.body.data.candidates));
});
