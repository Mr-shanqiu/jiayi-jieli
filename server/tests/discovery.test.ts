import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { startHarness, type Harness } from "./harness.ts";

/**
 * T-06 公开发现：首页精选、目录组合筛选、详情、档期、收藏与举报。
 * 真实 PostgreSQL + 真实图片处理；不 mock 审核与可见性。
 */
let h: Harness;
let pngBuffer: Buffer;
let reviewer: ReturnType<Harness["client"]>;
let owner: ReturnType<Harness["client"]>;
let publishedId: string;
let pendingId: string;
let archivedId: string;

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

async function uploadPhotos(client: ReturnType<Harness["client"]>) {
  const ids: string[] = [];
  const csrf = client.csrfToken ?? (await client.me());
  for (let i = 0; i < 4; i += 1) {
    const res = await fetch(`${h.url}/api/v1/uploads?purpose=DRESS`, {
      method: "POST",
      headers: {
        "content-type": "image/png",
        "x-csrf-token": csrf,
        cookie: [...client.cookieJar.entries()].map(([k, v]) => `${k}=${v}`).join("; "),
        "x-forwarded-for": `10.30.${i + 1}.${Math.floor(Math.random() * 200)}`,
      },
      body: pngBuffer,
    });
    const body = (await res.json()) as any;
    assert.equal(res.status, 201, JSON.stringify(body));
    ids.push(body.data.assetId);
  }
  return ids;
}

async function createAndApprove(opts: {
  nickname: string;
  title: string;
  overrides?: Record<string, unknown>;
  approve?: boolean;
  publish?: boolean;
}) {
  const client = h.client();
  const phone = h.phone();
  await client.login(phone, opts.nickname);
  await h.grantIdentity(opts.nickname);
  const csrf = await client.me();
  const created = await client.post("/api/v1/dresses", {}, { csrf });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const dressId = created.body.data.dressId as string;
  const photos = await uploadPhotos(client);
  const patched = await client.patch(
    `/api/v1/dresses/${dressId}/draft`,
    { expectedVersion: created.body.data.version, title: opts.title, ...DRAFT, photoAssetIds: photos, ...(opts.overrides ?? {}) },
    { csrf },
  );
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  const submit = await client.post(
    `/api/v1/dresses/${dressId}/submit`,
    {
      expectedVersion: patched.body.data.version,
      policyVersion: "v1-draft",
      declarations: { ownsRightToLend: true, photoAuthorized: true, informationTrue: true, acceptsRules: true },
    },
    { csrf },
  );
  assert.equal(submit.status, 200, JSON.stringify(submit.body));
  const revisionId = (await h.sql(`SELECT id FROM dress_revisions WHERE dress_id=$1`, [dressId])).rows[0].id as string;

  if (opts.approve !== false) {
    const review = await reviewer.post(
      `/api/v1/admin/dress-revisions/${revisionId}/review`,
      { decision: "APPROVE" },
      { csrf: await reviewer.me() },
    );
    assert.equal(review.status, 200, JSON.stringify(review.body));
  }
  if (opts.publish) {
    const list = await client.get("/api/v1/me/dresses");
    const mine = list.body.data.items.find((item: { id: string }) => item.id === dressId);
    const pub = await client.post(
      `/api/v1/dresses/${dressId}/publication`,
      { expectedVersion: mine.version, acceptingRequests: true },
      { csrf },
    );
    assert.equal(pub.status, 200, JSON.stringify(pub.body));
  }
  return { client, dressId, revisionId, photos, phone };
}

before(async () => {
  h = await startHarness();
  pngBuffer = await sharp({ create: { width: 900, height: 1200, channels: 3, background: { r: 238, g: 234, b: 228 } } })
    .png()
    .toBuffer();

  reviewer = h.client();
  await reviewer.login(h.phone(), "发现审核员");
  await h.sql(`INSERT INTO staff_roles (user_id, role) SELECT id, 'REVIEWER' FROM users WHERE nickname='发现审核员'`);
  await h.sql(
    `INSERT INTO staff_mfa (user_id, encrypted_secret, verified_at) SELECT id, 'x', now() FROM users WHERE nickname='发现审核员'`,
  );
  await h.assureStaff("发现审核员");

  // 已审核并开放申请
  const ready = await createAndApprove({ nickname: "缎面主人", title: "月光缎面主纱", approve: true, publish: true });
  publishedId = ready.dressId;
  owner = ready.client;

  // 已审核但未开放申请
  const paused = await createAndApprove({ nickname: "锦绣主人", title: "锦绣如意嫁衣", approve: true, publish: false });
  // 保持未开放
  void paused;

  // 已审核 + 开放 + 归档
  const archived = await createAndApprove({ nickname: "归档主人", title: "香槟花影礼服", approve: true, publish: true });
  archivedId = archived.dressId;
  await h.sql(`UPDATE dresses SET archived_at=now(), accepting_requests=false WHERE id=$1`, [archivedId]);

  // 待审（从未公开）
  const pending = await createAndApprove({ nickname: "待审主人", title: "尚未审核的嫁衣", approve: false });
  pendingId = pending.dressId;
});

after(async () => {
  await h.close();
});

it("AC-028 首页精选不含未审/归档礼服，无虚构统计", async () => {
  await h.sql(`INSERT INTO featured_dresses (dress_id, sort_order) VALUES ($1, 0), ($2, 1)`, [
    publishedId,
    pendingId,
  ]);
  await h.sql(`INSERT INTO featured_dresses (dress_id, sort_order) VALUES ($1, 2)`, [archivedId]);
  const anon = h.client();
  const home = await anon.get("/api/v1/home");
  assert.equal(home.status, 200);
  const ids = home.body.data.featuredDresses.map((d: { id: string }) => d.id);
  assert.ok(ids.includes(publishedId));
  assert.ok(!ids.includes(pendingId), "待审礼服不能出现在精选");
  assert.ok(!ids.includes(archivedId), "归档礼服不能出现在精选");
  // 没有任何“已帮助 N 对”之类统计字段
  assert.equal(home.body.data.stats, undefined);
  for (const dress of home.body.data.featuredDresses) {
    assert.equal(typeof dress.owner.completedCount, "number");
    assert.ok(!("phone" in dress));
    assert.ok(!("phoneMasked" in dress.owner));
  }
  const cfg = home.body.data.publicConfig;
  assert.equal(cfg.currency, "CNY");
  assert.deepEqual(cfg.depositTiersFen, [0, 20000, 50000]);
  assert.equal(cfg.contact, null, "未配置联系方式时不能编造");
});

it("AC-029 新礼服显示真实 0 次接力与新加入，不生成评价", async () => {
  const anon = h.client();
  const detail = await anon.get(`/api/v1/dresses/${publishedId}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.data.owner.completedCount, 0);
  assert.ok(detail.body.data.owner.joinedAt);
  assert.equal(detail.body.data.reviews, undefined);
  assert.equal(detail.body.data.rating, undefined);
});

it("AC-026 目录组合筛选：关键词/品类/城市/尺码/费用/交付方式同时生效", async () => {
  const anon = h.client();
  const all = await anon.get("/api/v1/dresses");
  assert.equal(all.status, 200);
  assert.ok(all.body.data.items.length >= 1);

  const byCity = await anon.get("/api/v1/dresses?cityCode=330100");
  assert.ok(byCity.body.data.items.every((d: { cityCode: string }) => d.cityCode === "330100"));
  assert.ok(byCity.body.data.items.some((d: { id: string }) => d.id === publishedId));

  const bySize = await anon.get("/api/v1/dresses?size=L");
  assert.ok(bySize.body.data.items.every((d: { sizeLabels: string[] }) => d.sizeLabels.includes("L")));
  assert.ok(!bySize.body.data.items.some((d: { id: string }) => d.id === publishedId));

  const byFee = await anon.get("/api/v1/dresses?maxCleaningFen=10000");
  assert.ok(byFee.body.data.items.every((d: { cleaningCapFen: number }) => d.cleaningCapFen <= 10000));
  assert.ok(!byFee.body.data.items.some((d: { id: string }) => d.id === publishedId));

  const combo = await anon.get("/api/v1/dresses?category=CHINESE_BRIDAL&cityCode=330100");
  assert.ok(combo.body.data.items.every((d: { category: string; cityCode: string }) => d.category === "CHINESE_BRIDAL" && d.cityCode === "330100"));

  const nonsense = await anon.get("/api/v1/dresses?q=完全不存在的礼服名称xyz");
  assert.equal(nonsense.status, 200);
  assert.deepEqual(nonsense.body.data.items, []);
  assert.equal(nonsense.body.data.nextCursor, null);
});

it("AC-026 日期筛选按完整占用区间，暂停申请的礼服不出现", async () => {
  const anon = h.client();
  // 先给已发布礼服制造一个占用：直接写入订单与保留记录（订单模块在 T-07）。
  const borrower = h.client();
  await borrower.login(h.phone(), "占用用户");
  const ownerId = (await h.sql(`SELECT owner_id FROM dresses WHERE id=$1`, [publishedId])).rows[0].owner_id;
  const borrowerId = (await h.sql(`SELECT id FROM users WHERE nickname='占用用户'`)).rows[0].id;
  const order = await h.sql(
    `INSERT INTO orders (order_no, borrower_id, owner_id, dress_id, dress_revision_id, state,
       review_expires_at, use_start, use_end, occupied_start, occupied_end_exclusive,
       dispatch_by, receive_by, return_ship_by, expected_return_at, quote_snapshot_json, dress_snapshot_json, policy_snapshot_json)
     SELECT 'TEST0001', $1, $2, d.id, d.approved_revision_id, 'CONFIRMED', now(), '2026-12-12','2026-12-13',
       '2026-12-05','2026-12-22','2026-12-05','2026-12-09','2026-12-15','2026-12-18','{}','{}','{}'
     FROM dresses d WHERE d.id=$3 RETURNING id`,
    [borrowerId, ownerId, publishedId],
  );
  const orderId = order.rows[0].id;
  await h.sql(
    `INSERT INTO reservations (dress_id, order_id, start_date, end_date_exclusive, state)
     VALUES ($1,$2,'2026-12-05','2026-12-22','CONFIRMED')`,
    [publishedId, orderId],
  );

  const conflicting = await anon.get("/api/v1/dresses?useStart=2026-12-12&useEnd=2026-12-13");
  assert.ok(
    !conflicting.body.data.items.some((d: { id: string }) => d.id === publishedId),
    "占用区间内的日期不能返回该礼服",
  );

  const free = await anon.get("/api/v1/dresses?useStart=2027-03-01&useEnd=2027-03-02");
  assert.ok(free.body.data.items.some((d: { id: string }) => d.id === publishedId), "空闲档期应可申请");

  // 日期筛选只返回 accepting_requests 的礼服
  assert.ok(free.body.data.items.every((d: { acceptingRequests: boolean }) => d.acceptingRequests === true));

  const badRange = await anon.get("/api/v1/dresses?useStart=2026-12-13&useEnd=2026-12-12");
  assert.equal(badRange.status, 422);
});

it("AC-028 未审/归档礼服：详情 404 或不可申请摘要，公开图仅限已审礼服", async () => {
  const anon = h.client();
  const pendingDetail = await anon.get(`/api/v1/dresses/${pendingId}`);
  assert.equal(pendingDetail.status, 404, "从未公开的待审礼服必须 404");

  const archivedDetail = await anon.get(`/api/v1/dresses/${archivedId}`);
  assert.equal(archivedDetail.status, 200, "曾经公开的礼服保留可理解的不可借摘要");
  assert.equal(archivedDetail.body.data.canApply, false);
  assert.equal(archivedDetail.body.data.unavailableReason, "ARCHIVED");

  // 公开图：已审礼服可匿名读取，待审礼服图片不可匿名读取
  const publishedPhotos = (await h.sql(`SELECT photo_asset_ids FROM dress_revisions WHERE dress_id=$1`, [publishedId]))
    .rows[0].photo_asset_ids as string[];
  const okFile = await anon.get(`/api/v1/uploads/${publishedPhotos[0]}/file`);
  assert.equal(okFile.status, 200);

  const pendingPhotos = (await h.sql(`SELECT photo_asset_ids FROM dress_revisions WHERE dress_id=$1`, [pendingId]))
    .rows[0].photo_asset_ids as string[];
  const blockedFile = await anon.get(`/api/v1/uploads/${pendingPhotos[0]}/file`);
  assert.equal(blockedFile.status, 404);
});

it("AC-096 详情不泄露手机号/地址/原始对象键，且费用三元一致", async () => {
  const anon = h.client();
  const detail = await anon.get(`/api/v1/dresses/${publishedId}`);
  const text = JSON.stringify(detail.body);
  assert.ok(!/phone|ciphertext|object_key|lookup_hmac/i.test(text), `详情不应包含隐私字段：${text.slice(0, 400)}`);
  const data = detail.body.data;
  // 可退押金 / 清洗上限 / 暂付：只从后端返回，前端不自行相加
  assert.equal(data.depositFen, 20000);
  assert.equal(data.cleaningCapFen, 12800);
  assert.equal(data.agreedValueFen, 100000);
  assert.equal(data.currency, "CNY");
  assert.ok(data.acceptingRequests);
  assert.equal(data.canApply, true);
});

it("档期接口：返回占用区间与完整计划", async () => {
  const anon = h.client();
  const res = await anon.get(
    `/api/v1/dresses/${publishedId}/availability?from=2026-12-01&to=2026-12-31&useStart=2026-12-12&useEnd=2026-12-13`,
  );
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const data = res.body.data;
  assert.ok(Array.isArray(data.disabledRanges));
  assert.ok(data.disabledRanges.some((r: { reason: string }) => r.reason === "RESERVED"));
  assert.equal(data.available, false, "已被占用的日期不可申请");
  assert.equal(data.computedSchedule.occupiedStart, "2026-12-05");
  assert.equal(data.computedSchedule.occupiedEndExclusive, "2026-12-22");

  const tooLong = await anon.get(`/api/v1/dresses/${publishedId}/availability?from=2026-01-01&to=2027-01-01`);
  assert.equal(tooLong.status, 422);
});

it("收藏：幂等、列表含下架标识、不能收藏不存在的礼服", async () => {
  const user = h.client();
  await user.login(h.phone(), "收藏用户");
  const csrf = await user.me();
  const first = await user.request("PUT", `/api/v1/me/favorites/${publishedId}`, undefined, { csrf });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const again = await user.request("PUT", `/api/v1/me/favorites/${publishedId}`, undefined, { csrf });
  assert.equal(again.status, 200);
  const count = await h.sql(
    `SELECT count(*)::int AS n FROM favorites WHERE dress_id=$1 AND user_id=(SELECT id FROM users WHERE nickname='收藏用户')`,
    [publishedId],
  );
  assert.equal(count.rows[0].n, 1, "重复收藏不产生重复行");

  await user.request("PUT", `/api/v1/me/favorites/${archivedId}`, undefined, { csrf });
  const list = await user.get("/api/v1/me/favorites");
  assert.equal(list.status, 200);
  const archivedItem = list.body.data.items.find((item: { dressId: string }) => item.dressId === archivedId);
  assert.equal(archivedItem.borrowable, false);
  assert.equal(archivedItem.unavailableLabel, "暂不可借");

  const missing = await user.request("PUT", "/api/v1/me/favorites/00000000-0000-0000-0000-000000000000", undefined, { csrf });
  assert.equal(missing.status, 404);

  const removed = await user.request("DELETE", `/api/v1/me/favorites/${publishedId}`, undefined, { csrf });
  assert.equal(removed.status, 200);
  const after = await user.get("/api/v1/me/favorites");
  assert.ok(!after.body.data.items.some((item: { dressId: string }) => item.dressId === publishedId));

  const anon = h.client();
  const anonList = await anon.get("/api/v1/me/favorites");
  assert.equal(anonList.status, 401);
});

it("登录后目录返回 isFavorite；自己的礼服 canApply=false", async () => {
  const me = await owner.get("/api/v1/dresses?cityCode=330100");
  assert.equal(me.status, 200);
  const mine = me.body.data.items.find((d: { id: string }) => d.id === publishedId);
  assert.equal(mine.isFavorite, false);

  const detail = await owner.get(`/api/v1/dresses/${publishedId}`);
  assert.equal(detail.body.data.canApply, false);
  assert.equal(detail.body.data.unavailableReason, "SELF_OWNED");
});

it("举报需要登录且不向被举报者暴露举报人", async () => {
  const anon = h.client();
  const denied = await anon.post("/api/v1/reports", { dressId: publishedId, reasonCode: "WRONG_INFO" });
  assert.equal(denied.status, 401);

  const reporter = h.client();
  await reporter.login(h.phone(), "举报用户");
  const csrf = await reporter.me();
  const created = await reporter.post(
    "/api/v1/reports",
    { dressId: publishedId, reasonCode: "WRONG_INFO", text: "尺寸与实物不符" },
    { csrf },
  );
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.ok(created.body.data.caseId);

  const row = await h.sql(`SELECT reporter_id, state FROM content_reports WHERE id=$1`, [created.body.data.caseId]);
  assert.equal(row.rows[0].state, "OPEN");
  // 被举报礼服详情不包含举报信息
  const detail = await anon.get(`/api/v1/dresses/${publishedId}`);
  assert.ok(!JSON.stringify(detail.body).includes("举报用户"));
});

it("目录排序与游标分页稳定，不重复不漏项", async () => {
  const anon = h.client();
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; page < 10; page += 1) {
    const url: string = `/api/v1/dresses?limit=1${cursor ? `&cursor=${cursor}` : ""}`;
    const res = await anon.get(url);
    assert.equal(res.status, 200);
    for (const item of res.body.data.items as Array<{ id: string }>) {
      assert.ok(!seen.has(item.id), "分页不能重复返回同一礼服");
      seen.add(item.id);
    }
    cursor = res.body.data.nextCursor;
    if (!cursor) break;
  }
  assert.ok(seen.size >= 2, "应遍历到全部公开礼服");

  const badCursor = await anon.get("/api/v1/dresses?cursor=not-a-cursor");
  assert.equal(badCursor.status, 422);

  const sorted = await anon.get("/api/v1/dresses?sort=cleaning_asc&limit=50");
  const fees = sorted.body.data.items.map((d: { cleaningCapFen: number }) => d.cleaningCapFen);
  const ascending = [...fees].sort((a, b) => a - b);
  assert.deepEqual(fees, ascending, "清洗费从低到高排序");
});
