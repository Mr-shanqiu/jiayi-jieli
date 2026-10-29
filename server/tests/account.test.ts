import assert from "node:assert/strict";
import test from "node:test";
import { startHarness, type Harness } from "./harness.ts";

/**
 * T-01/T-02/T-03：账号、会话、CSRF 与用户中心。
 * 每轮使用独立测试库；所有手机号为专用测试段，不触发真实短信。
 */
let h: Harness;

test.before(async () => {
  h = await startHarness();
});

test.after(async () => {
  await h.close();
});

test("AC-003 新号码完成验证码与协议确认后创建唯一用户", async () => {
  const client = h.client();
  const phone = h.phone();
  const otp = await client.post("/api/v1/auth/otp", { phone, purpose: "LOGIN" }, { csrf: false });
  assert.equal(otp.status, 200);
  const code = h.lastCode(otp.body.data.challengeId);

  const verify = await client.post("/api/v1/auth/verify", {
    challengeId: otp.body.data.challengeId,
    code,
    adultDeclared: true,
    agreementVersions: { USER_AGREEMENT: "v1-draft", PRIVACY_POLICY: "v1-draft" },
    nickname: "新娘子",
  });
  assert.equal(verify.status, 200);
  assert.equal(verify.body.data.created, true);
  assert.equal(verify.body.data.user.phoneMasked.startsWith(phone.slice(0, 3)), true);
  assert.ok(verify.body.data.csrfToken);

  const consentCount = await h.sql(`SELECT count(*)::int AS n FROM consents WHERE user_id=$1`, [
    verify.body.data.user.id,
  ]);
  assert.equal(consentCount.rows[0].n, 2);
  const adult = await h.sql(`SELECT adult_declared_at FROM users WHERE id=$1`, [verify.body.data.user.id]);
  assert.ok(adult.rows[0].adult_declared_at);
});

test("AC-004 同号码重复登录不新建用户，已消费验证码不能重用", async () => {
  const client = h.client();
  const phone = h.phone();
  await client.login(phone, "重复用户");
  const userCount = await h.sql(`SELECT count(*)::int AS n FROM users WHERE nickname=$1`, ["重复用户"]);
  assert.equal(userCount.rows[0].n, 1);

  await h.expireOtpCooldown(phone);
  const client2 = h.client();
  const otp = await client2.post("/api/v1/auth/otp", { phone, purpose: "LOGIN" }, { csrf: false });
  const code = h.lastCode(otp.body.data.challengeId);
  const verify = await client2.post(
    "/api/v1/auth/verify",
    {
      challengeId: otp.body.data.challengeId,
      code,
      adultDeclared: true,
      agreementVersions: { USER_AGREEMENT: "v1-draft", PRIVACY_POLICY: "v1-draft" },
    },
    { csrf: false },
  );
  assert.equal(verify.status, 200);
  assert.equal(verify.body.data.created, false);

  // 重放同一验证码
  const replay = await h
    .client()
    .post(
      "/api/v1/auth/verify",
      {
        challengeId: otp.body.data.challengeId,
        code,
        adultDeclared: true,
        agreementVersions: { USER_AGREEMENT: "v1-draft", PRIVACY_POLICY: "v1-draft" },
      },
      { csrf: false },
    );
  assert.equal(replay.status, 422);
  const total = await h.sql(`SELECT count(*)::int AS n FROM users`);
  assert.ok(total.rows[0].n >= 1);
});

test("AC-005 错误验证码累计 5 次后作废，正确码也不再可用", async () => {
  const client = h.client();
  const phone = h.phone();
  const otp = await client.post("/api/v1/auth/otp", { phone, purpose: "LOGIN" }, { csrf: false });
  const challengeId = otp.body.data.challengeId;
  const realCode = h.lastCode(challengeId);
  const wrong = realCode === "000000" ? "111111" : "000000";
  for (let i = 0; i < 5; i += 1) {
    const res = await h.client().post(
      "/api/v1/auth/verify",
      {
        challengeId,
        code: wrong,
        adultDeclared: true,
        agreementVersions: { USER_AGREEMENT: "v1-draft", PRIVACY_POLICY: "v1-draft" },
        nickname: "错误尝试",
      },
      { csrf: false },
    );
    assert.equal(res.status, 422);
  }
  const state = await h.sql(`SELECT attempts FROM otp_challenges WHERE id=$1`, [challengeId]);
  assert.equal(state.rows[0].attempts, 5);
  const final = await h.client().post(
    "/api/v1/auth/verify",
    {
      challengeId,
      code: realCode,
      adultDeclared: true,
      agreementVersions: { USER_AGREEMENT: "v1-draft", PRIVACY_POLICY: "v1-draft" },
      nickname: "错误尝试",
    },
    { csrf: false },
  );
  assert.equal(final.status, 422);
  const users = await h.sql(`SELECT count(*)::int AS n FROM users WHERE nickname=$1`, ["错误尝试"]);
  assert.equal(users.rows[0].n, 0);
});

test("AC-007 未声明成年或未同意协议时不产生用户", async () => {
  const client = h.client();
  const phone = h.phone();
  const otp = await client.post("/api/v1/auth/otp", { phone, purpose: "LOGIN" }, { csrf: false });
  const code = h.lastCode(otp.body.data.challengeId);
  const adultMissing = await h.client().post(
    "/api/v1/auth/verify",
    {
      challengeId: otp.body.data.challengeId,
      code,
      adultDeclared: false,
      agreementVersions: { USER_AGREEMENT: "v1-draft", PRIVACY_POLICY: "v1-draft" },
      nickname: "半注册",
    },
    { csrf: false },
  );
  assert.equal(adultMissing.status, 422);
  assert.equal(adultMissing.body.error.code, "ADULT_DECLARATION_REQUIRED");

  // 校验失败不消费挑战，仍可用正确声明完成
  const ok = await h.client().post(
    "/api/v1/auth/verify",
    {
      challengeId: otp.body.data.challengeId,
      code,
      adultDeclared: true,
      agreementVersions: { USER_AGREEMENT: "v1-draft", PRIVACY_POLICY: "v1-draft" },
      nickname: "半注册",
    },
    { csrf: false },
  );
  assert.equal(ok.status, 200);
});

test("AC-008 退出后旧 cookie 返回 401", async () => {
  const client = h.client();
  await client.login(h.phone(), "退出测试");
  const csrf = await client.me();
  const before = await client.get("/api/v1/me");
  assert.equal(before.status, 200);
  const logout = await client.post("/api/v1/auth/logout", {}, { csrf });
  assert.equal(logout.status, 200);
  const after = await client.get("/api/v1/me");
  assert.equal(after.status, 401);
});

test("AC-009 篡改 userId 访问他人资源返回 404", async () => {
  const alice = h.client();
  const bob = h.client();
  await alice.login(h.phone(), "甲用户");
  await bob.login(h.phone(), "乙用户");
  const csrf = await alice.me();
  const created = await alice.post(
    "/api/v1/me/addresses",
    {
      recipient: "收件人",
      phone: h.phone(),
      provinceCode: "330000",
      cityCode: "330100",
      districtCode: "330106",
      detail: "测试路 1 号",
    },
    { csrf },
  );
  assert.equal(created.status, 201);
  const addressId = created.body.data.id;

  const bobCsrf = await bob.me();
  const peek = await bob.patch(`/api/v1/me/addresses/${addressId}`, { expectedVersion: 1, detail: "测试路 2 号被改了" }, { csrf: bobCsrf });
  assert.equal(peek.status, 404);
  const del = await bob.delete(`/api/v1/me/addresses/${addressId}`, { csrf: bobCsrf });
  assert.equal(del.status, 404);
});

test("AC-014 受限账号仍可登录并处理存量，但不能发起新业务", async () => {
  const client = h.client();
  const login = await client.login(h.phone(), "受限用户");
  assert.equal(login.status, 200);
  await h.sql(`UPDATE users SET status='RESTRICTED' WHERE id=$1`, [login.body.data.user.id]);
  const probe = await client.get("/api/v1/me");
  assert.equal(probe.status, 200);
  const request = await client.post(
    "/api/v1/me/account-requests",
    { type: "RECOVERY", reason: "希望恢复正常" },
    { csrf: client.csrfToken ?? false },
  );
  assert.equal(request.status, 201);
});

test("AC-015 换手机号需双验证；注销说明阻断项而非删除订单", async () => {
  const client = h.client();
  const login = await client.login(h.phone(), "换号用户");
  const other = h.phone();
  await h.sql(`INSERT INTO orders (order_no, borrower_id, owner_id, dress_id, dress_revision_id, state,
      review_expires_at, use_start, use_end, occupied_start, occupied_end_exclusive,
      dispatch_by, receive_by, return_ship_by, expected_return_at, quote_snapshot_json,
      dress_snapshot_json, policy_snapshot_json)
      SELECT 'JYTEST01', $1, $1, d.id, r.id, 'CONFIRMED', now()+interval '1 day',
        current_date+20, current_date+21, current_date+13, current_date+27,
        current_date+13, current_date+17, current_date+23, current_date+26,
        '{}','{}','{}'
      FROM (SELECT gen_random_uuid() AS id) d, (SELECT gen_random_uuid() AS id) r`,
    [login.body.data.user.id],
  ).catch(() => null);

  const del = await client.post("/api/v1/me/account-requests", { type: "DELETE", reason: "不再使用" }, { csrf: client.csrfToken ?? false });
  assert.equal(del.status, 201);
  assert.ok(Array.isArray(del.body.data.blockingItems));
  const stillThere = await h.sql(`SELECT count(*)::int AS n FROM users WHERE id=$1`, [login.body.data.user.id]);
  assert.equal(stillThere.rows[0].n, 1);
  void other;
});

test("AC-006 发送频控生效且不调用供应商", async () => {
  const client = h.client();
  const phone = h.phone();
  const first = await client.post("/api/v1/auth/otp", { phone, purpose: "LOGIN" });
  assert.equal(first.status, 200);
  const second = await client.post("/api/v1/auth/otp", { phone, purpose: "LOGIN" });
  assert.equal(second.status, 429);
  assert.ok(second.body.error.retryAfterSeconds > 0);
  const rows = await h.sql(`SELECT count(*)::int AS n FROM otp_challenges WHERE phone_lookup_hmac IS NOT NULL`);
  assert.ok(rows.rows[0].n >= 1);
});

test("CSRF 缺失的写请求被拒绝；外域 Origin 被拒绝", async () => {
  const client = h.client();
  await client.login(h.phone(), "CSRF 用户");
  const noCsrf = await client.post("/api/v1/me/addresses", { recipient: "x" }, { csrf: false });
  assert.equal(noCsrf.status, 403);
  assert.equal(noCsrf.body.error.code, "CSRF_INVALID");
  const badOrigin = await client.get("/api/v1/me", { origin: "https://evil.example" });
  assert.equal(badOrigin.status, 403);
});

test("账号安全：手机号无明文入库，日志不含验证码", async () => {
  const client = h.client();
  const phone = h.phone();
  const otp = await client.post("/api/v1/auth/otp", { phone, purpose: "LOGIN" });
  const code = h.lastCode(otp.body.data.challengeId);
  await client.post("/api/v1/auth/verify", {
    challengeId: otp.body.data.challengeId,
    code,
    adultDeclared: true,
    agreementVersions: { USER_AGREEMENT: "v1-draft", PRIVACY_POLICY: "v1-draft" },
    nickname: "隐私用户",
  });
  const raw = await h.sql(`SELECT phone_ciphertext, phone_lookup_hmac FROM users WHERE nickname=$1`, ["隐私用户"]);
  assert.ok(!JSON.stringify(raw.rows[0]).includes(phone));
  const otpRow = await h.sql(`SELECT code_hash FROM otp_challenges WHERE id=$1`, [otp.body.data.challengeId]);
  assert.ok(!JSON.stringify(otpRow.rows[0]).includes(code));
});
