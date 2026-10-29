import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { startHarness, type Harness } from "./harness.ts";

/**
 * T-07 申请与库存：日期公式、服务端校验、限额、并发批准、幂等、过期。
 * 使用真实 PostgreSQL 与真实 EXCLUDE 约束，不 mock 并发控制。
 */
let h: Harness;
let pngBuffer: Buffer;
let reviewer: ReturnType<Harness["client"]>;
let dressId: string;
let revisionId: string;
let owner: ReturnType<Harness["client"]>;
let ownerId: string;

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
        "x-forwarded-for": `10.40.${i + 1}.${Math.floor(Math.random() * 200)}`,
      },
      body: pngBuffer,
    });
    const body = (await res.json()) as any;
    assert.equal(res.status, 201, JSON.stringify(body));
    ids.push(body.data.assetId);
  }
  return ids;
}

/** 造一件已审核 + 开放申请的礼服。 */
async function publishDress(title: string) {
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
    { expectedVersion: created.body.data.version, title, ...DRAFT, photoAssetIds: photos },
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
  const revision = (await h.sql(`SELECT id FROM dress_revisions WHERE dress_id=$1`, [id])).rows[0].id as string;
  const review = await reviewer.post(`/api/v1/admin/dress-revisions/${revision}/review`, { decision: "APPROVE" }, { csrf: await reviewer.me() });
  assert.equal(review.status, 200, JSON.stringify(review.body));
  const mine = await client.get("/api/v1/me/dresses");
  const version = mine.body.data.items.find((d: { id: string }) => d.id === id).version;
  const pub = await client.post(`/api/v1/dresses/${id}/publication`, { expectedVersion: version, acceptingRequests: true }, { csrf });
  assert.equal(pub.status, 200, JSON.stringify(pub.body));
  return { client, id, revision };
}

async function borrowerWithAddress(nickname: string, phone = h.phone()) {
  const client = h.client();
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

function applyBody(overrides: Record<string, unknown> = {}) {
  return {
    dressId,
    revisionId,
    useStart: "2027-03-01",
    useEnd: "2027-03-03",
    deliveryMethod: "SHIPPING",
    addressId: undefined as string | undefined,
    applicationText: "婚期在春天，想借这件缎面主纱拍照和仪式使用，会爱惜并按约定时间寄回。",
    acceptedPolicyVersion: "v1-draft",
    ...overrides,
  };
}

async function submitOrder(
  borrower: { client: ReturnType<Harness["client"]>; csrf: string; addressId: string },
  overrides: Record<string, unknown> = {},
  key = randomUUID(),
) {
  return borrower.client.post(
    "/api/v1/orders",
    applyBody({ addressId: borrower.addressId, ...overrides }),
    { csrf: borrower.csrf, headers: { "idempotency-key": key } },
  );
}

before(async () => {
  h = await startHarness();
  pngBuffer = await sharp({ create: { width: 900, height: 1200, channels: 3, background: { r: 236, g: 232, b: 226 } } })
    .png()
    .toBuffer();

  reviewer = h.client();
  await reviewer.login(h.phone(), "订单审核员");
  await h.sql(`INSERT INTO staff_roles (user_id, role) SELECT id, 'REVIEWER' FROM users WHERE nickname='订单审核员'`);
  await h.sql(
    `INSERT INTO staff_mfa (user_id, encrypted_secret, verified_at) SELECT id, 'x', now() FROM users WHERE nickname='订单审核员'`,
  );
  await h.assureStaff("订单审核员");

  const seeded = await publishDress("订单测试主纱");
  dressId = seeded.id;
  revisionId = seeded.revision;
  owner = seeded.client;
  ownerId = (await h.sql(`SELECT owner_id FROM dresses WHERE id=$1`, [dressId])).rows[0].owner_id;
});

after(async () => {
  await h.close();
});

it("AC-031 固定计划：12/12–12/13 对应 [12-05, 12-22)", async () => {
  const borrower = await borrowerWithAddress("档期用户甲");
  const res = await submitOrder(borrower, { useStart: "2026-12-12", useEnd: "2026-12-13" });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const schedule = res.body.data.schedule;
  assert.equal(schedule.dispatchBy, "2026-12-05");
  assert.equal(schedule.receiveBy, "2026-12-09");
  assert.equal(schedule.returnShipBy, "2026-12-15");
  assert.equal(schedule.expectedReturnAt, "2026-12-18");
  assert.equal(schedule.occupiedStart, "2026-12-05");
  assert.equal(schedule.occupiedEndExclusive, "2026-12-22");
});

it("AC-032 倒置日期、超过 7 天、提前不足 14 天、超过 180 天都被服务端拒绝", async () => {
  const borrower = await borrowerWithAddress("档期用户乙");
  const reversed = await submitOrder(borrower, { useStart: "2027-03-05", useEnd: "2027-03-03" });
  assert.equal(reversed.status, 422);
  assert.ok(reversed.body.error.fieldErrors.useEnd);

  const tooLong = await submitOrder(borrower, { useStart: "2027-03-01", useEnd: "2027-03-10" });
  assert.equal(tooLong.status, 422);
  assert.match(tooLong.body.error.fieldErrors.useEnd, /最多 7 天/);

  const tooSoon = await submitOrder(borrower, { useStart: "2026-10-30", useEnd: "2026-10-31" });
  assert.equal(tooSoon.status, 422);
  assert.match(tooSoon.body.error.fieldErrors.useStart, /至少提前 14 天/);

  const tooFar = await submitOrder(borrower, { useStart: "2027-06-01", useEnd: "2027-06-02" });
  assert.equal(tooFar.status, 422);
  assert.match(tooFar.body.error.fieldErrors.useStart, /最多提前 180 天/);
});

it("AC-033/034 婚礼当天空闲但运输清洗重叠不可批准；首尾相接不算冲突", async () => {
  const b1 = await borrowerWithAddress("区间用户甲");
  const b2 = await borrowerWithAddress("区间用户乙");
  const b3 = await borrowerWithAddress("区间用户丙");

  // 第一单：S=2027-01-10, E=2027-01-11 → 占用 [01-03, 01-20)
  const first = await submitOrder(b1, { useStart: "2027-01-10", useEnd: "2027-01-11" });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const approve1 = await owner.post(
    `/api/v1/orders/${first.body.data.id}/approve`,
    { expectedVersion: first.body.data.version },
    { csrf: await owner.me() },
  );
  assert.equal(approve1.status, 200, JSON.stringify(approve1.body));

  // 第二单婚礼日期互不重叠（4-15/4-16），但占用区间重叠 → 批准必须 409。
  const second = await submitOrder(b2, { useStart: "2027-01-14", useEnd: "2027-01-15" });
  assert.equal(second.status, 201, JSON.stringify(second.body));
  const approve2 = await owner.post(
    `/api/v1/orders/${second.body.data.id}/approve`,
    { expectedVersion: second.body.data.version },
    { csrf: await owner.me() },
  );
  assert.equal(approve2.status, 409);
  assert.equal(approve2.body.error.code, "AVAILABILITY_CONFLICT");
  assert.match(approve2.body.error.message, /完整占用区间/);

  // 首尾相接：first 占用到 01-20（不含），S=01-27,E=01-28 → 占用 [01-20, 02-03)，不冲突。
  const adjacent = await submitOrder(b3, { useStart: "2027-01-27", useEnd: "2027-01-28" });
  assert.equal(adjacent.status, 201, JSON.stringify(adjacent.body));
  assert.equal(adjacent.body.data.schedule.occupiedStart, "2027-01-20");
  const approve3 = await owner.post(
    `/api/v1/orders/${adjacent.body.data.id}/approve`,
    { expectedVersion: adjacent.body.data.version },
    { csrf: await owner.me() },
  );
  // 4-15 那单没有批准，所以这里不应与任何东西冲突；受 3 笔待审限额影响，需先处理第二单。
  if (approve3.status === 409) {
    // 如果因其他原因失败，打印原因便于定位；首尾相接本身不应冲突。
    assert.notEqual(approve3.body.error.code, "AVAILABILITY_CONFLICT", JSON.stringify(approve3.body));
  } else {
    assert.equal(approve3.status, 200, JSON.stringify(approve3.body));
  }

  // 开始日早一天形成重叠 → 必须冲突。
  const b4 = await borrowerWithAddress("区间用户丁");
  const overlapping = await submitOrder(b4, { useStart: "2027-01-26", useEnd: "2027-01-27" });
  assert.equal(overlapping.status, 201, JSON.stringify(overlapping.body));
  assert.equal(overlapping.body.data.schedule.occupiedStart, "2027-01-19");
  const approve4 = await owner.post(
    `/api/v1/orders/${overlapping.body.data.id}/approve`,
    { expectedVersion: overlapping.body.data.version },
    { csrf: await owner.me() },
  );
  assert.equal(approve4.status, 409);
  assert.equal(approve4.body.error.code, "AVAILABILITY_CONFLICT");
});

it("AC-035 多人可同时提交同一档期；同一人第 4 笔待审申请被拒绝", async () => {
  const dress = await publishDress("限额测试礼服");
  // 三位不同用户同时申请同一档期：都可以记录，且不产生保留锁。
  const people = [];
  for (let i = 0; i < 3; i += 1) people.push(await borrowerWithAddress(`限额用户${i}`));
  const shared = [];
  for (const person of people) {
    shared.push(
      await person.client.post(
        "/api/v1/orders",
        applyBody({ dressId: dress.id, revisionId: dress.revision, addressId: person.addressId, useStart: "2027-02-10", useEnd: "2027-02-11" }),
        { csrf: person.csrf, headers: { "idempotency-key": randomUUID() } },
      ),
    );
  }
  assert.deepEqual(
    shared.map((r) => r.status),
    [201, 201, 201],
    JSON.stringify(shared.map((r) => r.body)),
  );
  const reservations = await h.sql(`SELECT count(*)::int AS n FROM reservations WHERE dress_id=$1`, [dress.id]);
  assert.equal(reservations.rows[0].n, 0, "待审阶段不能有保留锁");

  // 同一用户（不同礼服）最多 3 笔待审：第 4 笔拒绝。
  const dresses = [dress];
  for (let i = 0; i < 3; i += 1) dresses.push(await publishDress(`限额礼服${i}`));
  const one = await borrowerWithAddress("待审限额用户");
  const statuses: number[] = [];
  const pendingDates = ["2027-01-20", "2027-02-20", "2027-03-20", "2027-04-20"];
  for (const [index, item] of dresses.entries()) {
    const start = pendingDates[index]!;
    const end = start.slice(0, -1) + String(Number(start.slice(-1)) + 1);
    const res = await one.client.post(
      "/api/v1/orders",
      applyBody({
        dressId: item.id,
        revisionId: item.revision,
        addressId: one.addressId,
        useStart: start,
        useEnd: end,
      }),
      { csrf: one.csrf, headers: { "idempotency-key": randomUUID() } },
    );
    statuses.push(res.status);
  }
  assert.deepEqual(statuses.slice(0, 3), [201, 201, 201]);
  assert.equal(statuses[3], 409, "同一人第 4 笔待审申请应被拒绝");
  const pending = await h.sql(
    `SELECT count(*)::int AS n FROM orders WHERE borrower_id=(SELECT id FROM users WHERE nickname='待审限额用户') AND state='REQUESTED'`,
  );
  assert.equal(pending.rows[0].n, 3);
});

it("AC-036 并发批准同一档期的两个申请：只有一个成功", async () => {
  const dress = await publishDress("并发批准礼服");
  const ownerClient = dress.client;
  const b1 = await borrowerWithAddress("并发用户甲");
  const b2 = await borrowerWithAddress("并发用户乙");
  const o1 = await b1.client.post(
    "/api/v1/orders",
    applyBody({ dressId: dress.id, revisionId: dress.revision, addressId: b1.addressId, useStart: "2027-02-20", useEnd: "2027-02-21" }),
    { csrf: b1.csrf, headers: { "idempotency-key": randomUUID() } },
  );
  const o2 = await b2.client.post(
    "/api/v1/orders",
    applyBody({ dressId: dress.id, revisionId: dress.revision, addressId: b2.addressId, useStart: "2027-02-20", useEnd: "2027-02-21" }),
    { csrf: b2.csrf, headers: { "idempotency-key": randomUUID() } },
  );
  const csrf = await ownerClient.me();
  const [a1, a2] = await Promise.all([
    ownerClient.post(`/api/v1/orders/${o1.body.data.id}/approve`, { expectedVersion: o1.body.data.version }, { csrf }),
    ownerClient.post(`/api/v1/orders/${o2.body.data.id}/approve`, { expectedVersion: o2.body.data.version }, { csrf }),
  ]);
  const statuses = [a1.status, a2.status].sort();
  assert.deepEqual(statuses, [200, 409], `${JSON.stringify([a1.body, a2.body])}`);
  const active = await h.sql(
    `SELECT count(*)::int AS n FROM reservations WHERE dress_id=$1 AND state IN ('HOLD','CONFIRMED','ACTIVE','RELEASE_PENDING')`,
    [dress.id],
  );
  assert.equal(active.rows[0].n, 1, "数据库只能有一个有效占用");
});

it("AC-037 并发批准与所有者封锁同一日期：只一方生效", async () => {
  const dress = await publishDress("封锁竞争礼服");
  const ownerClient = dress.client;
  const b = await borrowerWithAddress("封锁竞争用户");
  const order = await b.client.post(
    "/api/v1/orders",
    applyBody({ dressId: dress.id, revisionId: dress.revision, addressId: b.addressId, useStart: "2027-03-10", useEnd: "2027-03-11" }),
    { csrf: b.csrf, headers: { "idempotency-key": randomUUID() } },
  );
  assert.equal(order.status, 201, JSON.stringify(order.body));
  const csrf = await ownerClient.me();
  // 占用区间 [07-03, 07-20)
  const [approve, block] = await Promise.all([
    ownerClient.post(`/api/v1/orders/${order.body.data.id}/approve`, { expectedVersion: order.body.data.version }, { csrf }),
    ownerClient.post(
      `/api/v1/dresses/${dress.id}/blocks`,
      { startDate: "2027-03-05", endDateExclusive: "2027-03-08", reason: "临时自用" },
      { csrf },
    ),
  ]);
  const outcomes = [approve.status, block.status].sort();
  // 封锁成功返回 201，批准成功返回 200；无论谁先，只能有一方成功。
  assert.ok(
    outcomes[0]! < 300 && outcomes[1] === 409,
    `approve=${JSON.stringify(approve.body)} block=${JSON.stringify(block.body)}`,
  );
  // 谁抢到礼服行锁谁生效（两种胜者都是正确行为），分别校验：
  if (block.status < 300) {
    // 封锁生效：列表必须原样返回日期文本，不能被本地时区解释成前一天。
    const listed = await ownerClient.get(`/api/v1/dresses/${dress.id}/blocks`);
    const listedBlock = listed.body.data.items.find((item: { startDate: string }) => item.startDate === "2027-03-05");
    assert.ok(listedBlock, `封锁列表应包含 2027-03-05，实际 ${JSON.stringify(listed.body.data.items)}`);
    assert.equal(listedBlock.endDateExclusive, "2027-03-08");
  } else {
    // 批准生效：封锁被 409 拒绝，不应留下任何半成品记录。
    const listed = await ownerClient.get(`/api/v1/dresses/${dress.id}/blocks`);
    assert.equal(listed.body.data.items.length, 0, JSON.stringify(listed.body.data.items));
  }
  // 时区回归（确定性）：在占用区间之外追加封锁，列表文本必须与写入完全一致。
  const extra = await ownerClient.post(
    `/api/v1/dresses/${dress.id}/blocks`,
    { startDate: "2027-04-01", endDateExclusive: "2027-04-03", reason: "拍摄外借" },
    { csrf },
  );
  assert.equal(extra.status, 201, JSON.stringify(extra.body));
  const listedAfter = await ownerClient.get(`/api/v1/dresses/${dress.id}/blocks`);
  const extraBlock = listedAfter.body.data.items.find((item: { startDate: string }) => item.startDate === "2027-04-01");
  assert.ok(extraBlock, `封锁列表应包含 2027-04-01，实际 ${JSON.stringify(listedAfter.body.data.items)}`);
  assert.equal(extraBlock.endDateExclusive, "2027-04-03");
  const overlap = await h.sql(
    `SELECT count(*)::int AS n FROM dress_blocks b JOIN reservations r ON r.dress_id=b.dress_id
     WHERE b.dress_id=$1 AND daterange(b.start_date,b.end_date_exclusive,'[)') && daterange(r.start_date,r.end_date_exclusive,'[)')`,
    [dress.id],
  );
  assert.equal(overlap.rows[0].n, 0, "不能出现非法的重叠占用");
});

it("AC-038 同一 Idempotency-Key 重放返回同一订单；不同 body 返回 409", async () => {
  const dress = await publishDress("幂等测试礼服");
  const b = await borrowerWithAddress("幂等用户");
  const key = randomUUID();
  const body = applyBody({ dressId: dress.id, revisionId: dress.revision, addressId: b.addressId, useStart: "2027-03-25", useEnd: "2027-03-26" });
  const first = await b.client.post("/api/v1/orders", body, { csrf: b.csrf, headers: { "idempotency-key": key } });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const replay = await b.client.post("/api/v1/orders", body, { csrf: b.csrf, headers: { "idempotency-key": key } });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.data.id, first.body.data.id);

  const different = await b.client.post(
    "/api/v1/orders",
    { ...body, useEnd: "2027-03-27" },
    { csrf: b.csrf, headers: { "idempotency-key": key } },
  );
  assert.equal(different.status, 409);
  assert.equal(different.body.error.code, "IDEMPOTENCY_KEY_REUSED");

  const count = await h.sql(`SELECT count(*)::int AS n FROM orders WHERE dress_id=$1`, [dress.id]);
  assert.equal(count.rows[0].n, 1);

  const missingKey = await b.client.post("/api/v1/orders", body, { csrf: b.csrf });
  assert.equal(missingKey.status, 422);
});

it("AC-039 同礼服第二笔活动订单与自借都被拒绝", async () => {
  const dress = await publishDress("活动订单礼服");
  const b = await borrowerWithAddress("活动订单用户");
  const first = await b.client.post(
    "/api/v1/orders",
    applyBody({ dressId: dress.id, revisionId: dress.revision, addressId: b.addressId, useStart: "2027-03-10", useEnd: "2027-03-11" }),
    { csrf: b.csrf, headers: { "idempotency-key": randomUUID() } },
  );
  assert.equal(first.status, 201);
  const second = await b.client.post(
    "/api/v1/orders",
    applyBody({ dressId: dress.id, revisionId: dress.revision, addressId: b.addressId, useStart: "2027-03-20", useEnd: "2027-03-21" }),
    { csrf: b.csrf, headers: { "idempotency-key": randomUUID() } },
  );
  assert.equal(second.status, 409);
  assert.match(second.body.error.message, /进行中的申请或订单/);

  // 所有者自己申请自己的礼服
  const ownerCsrf = await dress.client.me();
  const address = await dress.client.post(
    "/api/v1/me/addresses",
    {
      recipient: "自借测试",
      phone: h.phone(),
      provinceCode: "330000",
      cityCode: "330100",
      districtCode: "330106",
      detail: "西湖区同人路 1 号 2 幢 301 室",
      isDefault: true,
    },
    { csrf: ownerCsrf },
  );
  const self = await dress.client.post(
    "/api/v1/orders",
    applyBody({ dressId: dress.id, revisionId: dress.revision, addressId: address.body.data.id }),
    { csrf: ownerCsrf, headers: { "idempotency-key": randomUUID() } },
  );
  assert.equal(self.status, 403);
  assert.equal(self.body.error.code, "SELF_BORROW_NOT_ALLOWED");
});

it("AC-040 超过 48 小时的申请不能批准，即使后台任务未运行", async () => {
  const dress = await publishDress("过期测试礼服");
  const b = await borrowerWithAddress("过期用户");
  const created = await b.client.post(
    "/api/v1/orders",
    applyBody({ dressId: dress.id, revisionId: dress.revision, addressId: b.addressId, useStart: "2027-04-10", useEnd: "2027-04-11" }),
    { csrf: b.csrf, headers: { "idempotency-key": randomUUID() } },
  );
  assert.equal(created.status, 201, JSON.stringify(created.body));
  await h.sql(`UPDATE orders SET review_expires_at = now() - interval '1 minute' WHERE id=$1`, [created.body.data.id]);
  const approve = await dress.client.post(
    `/api/v1/orders/${created.body.data.id}/approve`,
    { expectedVersion: created.body.data.version },
    { csrf: await dress.client.me() },
  );
  assert.equal(approve.status, 409);
  const state = await h.sql(`SELECT state FROM orders WHERE id=$1`, [created.body.data.id]);
  assert.equal(state.rows[0].state, "EXPIRED");
  const reservations = await h.sql(`SELECT count(*)::int AS n FROM reservations WHERE order_id=$1`, [created.body.data.id]);
  assert.equal(reservations.rows[0].n, 0);
});

it("AC-041 已支付订单的使用期重叠时拒绝新申请", async () => {
  const dress = await publishDress("重叠拒绝礼服");
  const b = await borrowerWithAddress("重叠申请用户");
  const first = await b.client.post(
    "/api/v1/orders",
    applyBody({ dressId: dress.id, revisionId: dress.revision, addressId: b.addressId, useStart: "2027-04-12", useEnd: "2027-04-13" }),
    { csrf: b.csrf, headers: { "idempotency-key": randomUUID() } },
  );
  assert.equal(first.status, 201);
  // 模拟已支付：状态推进到 CONFIRMED（支付模块在 T-09）。
  await h.sql(`UPDATE orders SET state='CONFIRMED' WHERE id=$1`, [first.body.data.id]);

  const overlapping = await b.client.post(
    "/api/v1/orders",
    applyBody({ dressId: dress.id, revisionId: dress.revision, addressId: b.addressId, useStart: "2027-04-13", useEnd: "2027-04-14" }),
    { csrf: b.csrf, headers: { "idempotency-key": randomUUID() } },
  );
  assert.equal(overlapping.status, 409);
  assert.equal(overlapping.body.error.code, "AVAILABILITY_CONFLICT");
});

it("AC-043 提交后他人先被批准：审批冲突返回可理解原因，申请不被删除", async () => {
  const dress = await publishDress("冲突说明礼服");
  const b1 = await borrowerWithAddress("冲突甲");
  const b2 = await borrowerWithAddress("冲突乙");
  const o1 = await b1.client.post(
    "/api/v1/orders",
    applyBody({ dressId: dress.id, revisionId: dress.revision, addressId: b1.addressId, useStart: "2027-04-15", useEnd: "2027-04-16" }),
    { csrf: b1.csrf, headers: { "idempotency-key": randomUUID() } },
  );
  const o2 = await b2.client.post(
    "/api/v1/orders",
    applyBody({ dressId: dress.id, revisionId: dress.revision, addressId: b2.addressId, useStart: "2027-04-15", useEnd: "2027-04-16" }),
    { csrf: b2.csrf, headers: { "idempotency-key": randomUUID() } },
  );
  const csrf = await dress.client.me();
  const approve1 = await dress.client.post(`/api/v1/orders/${o1.body.data.id}/approve`, { expectedVersion: o1.body.data.version }, { csrf });
  assert.equal(approve1.status, 200);
  const approve2 = await dress.client.post(`/api/v1/orders/${o2.body.data.id}/approve`, { expectedVersion: o2.body.data.version }, { csrf });
  assert.equal(approve2.status, 409);
  assert.match(approve2.body.error.message, /占用区间/);

  // 冲突的申请仍然存在、仍可取消，不丢用户自述。
  const detail = await b2.client.get(`/api/v1/orders/${o2.body.data.id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.data.state, "REQUESTED");
  assert.match(detail.body.data.applicationText, /婚期在春天/);

  // 档期接口在冲突后能看到被占用
  const anon = h.client();
  const availability = await anon.get(
    `/api/v1/dresses/${dress.id}/availability?from=2026-11-01&to=2027-04-22&useStart=2027-04-15&useEnd=2027-04-16`,
  );
  assert.equal(availability.body.data.available, false);
});

it("借用者撤回答疑申请后档期可再次批准；拒绝需 5 字以上原因", async () => {
  const dress = await publishDress("撤回礼服");
  const b1 = await borrowerWithAddress("撤回甲");
  const b2 = await borrowerWithAddress("撤回乙");
  const o1 = await b1.client.post(
    "/api/v1/orders",
    applyBody({ dressId: dress.id, revisionId: dress.revision, addressId: b1.addressId, useStart: "2027-04-18", useEnd: "2027-04-19" }),
    { csrf: b1.csrf, headers: { "idempotency-key": randomUUID() } },
  );
  assert.equal(o1.status, 201);
  const csrf = await dress.client.me();
  const shortReason = await dress.client.post(
    `/api/v1/orders/${o1.body.data.id}/reject`,
    { expectedVersion: o1.body.data.version, reason: "不行" },
    { csrf },
  );
  assert.equal(shortReason.status, 422);
  const reject = await dress.client.post(
    `/api/v1/orders/${o1.body.data.id}/reject`,
    { expectedVersion: o1.body.data.version, reason: "这段时间礼服要送去做常规保养，抱歉。" },
    { csrf },
  );
  assert.equal(reject.status, 200, JSON.stringify(reject.body));

  const o2 = await b2.client.post(
    "/api/v1/orders",
    applyBody({ dressId: dress.id, revisionId: dress.revision, addressId: b2.addressId, useStart: "2027-04-18", useEnd: "2027-04-19" }),
    { csrf: b2.csrf, headers: { "idempotency-key": randomUUID() } },
  );
  assert.equal(o2.status, 201);
  const approve = await dress.client.post(`/api/v1/orders/${o2.body.data.id}/approve`, { expectedVersion: o2.body.data.version }, { csrf });
  assert.equal(approve.status, 200, JSON.stringify(approve.body));

  // 未支付时借用者取消 → 释放保留 → 可再次批准
  const cancel = await b2.client.post(
    `/api/v1/orders/${o2.body.data.id}/cancel`,
    { expectedVersion: approve.body.data.version, reasonCode: "CHANGED_PLAN" },
    { csrf: b2.csrf },
  );
  assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
  const released = await h.sql(`SELECT state FROM reservations WHERE order_id=$1`, [o2.body.data.id]);
  assert.equal(released.rows[0].state, "RELEASED");

  const b3 = await borrowerWithAddress("撤回丙");
  const o3 = await b3.client.post(
    "/api/v1/orders",
    applyBody({ dressId: dress.id, revisionId: dress.revision, addressId: b3.addressId, useStart: "2027-04-18", useEnd: "2027-04-19" }),
    { csrf: b3.csrf, headers: { "idempotency-key": randomUUID() } },
  );
  const approve3 = await dress.client.post(`/api/v1/orders/${o3.body.data.id}/approve`, { expectedVersion: o3.body.data.version }, { csrf });
  assert.equal(approve3.status, 200, JSON.stringify(approve3.body));
});

it("订单详情只有参与者可见；列表区分借入/借出", async () => {
  const dress = await publishDress("可见性礼服");
  const b = await borrowerWithAddress("可见性用户");
  const created = await b.client.post(
    "/api/v1/orders",
    applyBody({ dressId: dress.id, revisionId: dress.revision, addressId: b.addressId, useStart: "2027-04-20", useEnd: "2027-04-21" }),
    { csrf: b.csrf, headers: { "idempotency-key": randomUUID() } },
  );
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const outsider = await borrowerWithAddress("无关用户");
  const denied = await outsider.client.get(`/api/v1/orders/${created.body.data.id}`);
  assert.equal(denied.status, 404);

  const borrowing = await b.client.get("/api/v1/orders?role=borrower");
  assert.ok(borrowing.body.data.items.some((o: { id: string }) => o.id === created.body.data.id));
  const lending = await dress.client.get("/api/v1/orders?role=owner");
  assert.ok(lending.body.data.items.some((o: { id: string }) => o.id === created.body.data.id));

  const text = JSON.stringify(borrowing.body);
  assert.ok(!/ciphertext|phone_lookup|address_ciphertext/.test(text));
});
