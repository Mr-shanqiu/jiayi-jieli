import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { startHarness, type Harness } from "./harness.ts";

/**
 * T-04/T-05：文件校验处理与礼服发布审核。
 * 使用真实 PostgreSQL 与真实 sharp 解码，不 mock 图片判定。
 */
let h: Harness;
let pngBuffer: Buffer;
let jpegWithExif: Buffer;
let reviewer: ReturnType<Harness["client"]>;

before(async () => {
  h = await startHarness();
  pngBuffer = await sharp({ create: { width: 800, height: 1000, channels: 3, background: { r: 240, g: 238, b: 232 } } })
    .png()
    .toBuffer();
  jpegWithExif = await sharp({
    create: { width: 800, height: 1000, channels: 3, background: { r: 220, g: 210, b: 205 } },
  })
    .withExifMerge({
      IFD0: { Copyright: "test", ImageDescription: "gps-like" },
      IFD3: { GPSLatitudeRef: "N", GPSLongitudeRef: "E" },
    })
    .withMetadata({ orientation: 6 })
    .jpeg()
    .toBuffer();


  reviewer = h.client();
  await reviewer.login(h.phone(), "审核员");
  const roleGrant = await h.sql(
    `INSERT INTO staff_roles (user_id, role) SELECT id, 'REVIEWER' FROM users WHERE nickname='审核员'`,
  );
  assert.equal(roleGrant.rowCount, 1);
  // 测试环境：直接标记 MFA 已绑定 + 会话 assurance（真实绑定流程见 admin.test.ts）。
  await h.sql(
    `INSERT INTO staff_mfa (user_id, encrypted_secret, verified_at)
     SELECT id, 'test-secret', now() FROM users WHERE nickname='审核员'`,
  );
  await h.assureStaff("审核员");
});

after(async () => {
  await h.close();
});

async function rawUpload(client: ReturnType<Harness["client"]>, buffer: Buffer, mime: string) {
  const csrf = client.csrfToken ?? (await client.me());
  const res = await fetch(`${h.url}/api/v1/uploads?purpose=DRESS`, {
    method: "POST",
    headers: {
      "content-type": mime,
      "x-csrf-token": csrf,
      cookie: [...client.cookieJar.entries()].map(([k, v]) => `${k}=${v}`).join("; "),
      "x-forwarded-for": `10.20.${Math.floor(Math.random() * 200)}.${Math.floor(Math.random() * 200)}`,
    },
    body: buffer,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

/**
 * 发布礼服的前置条件现在是「实名已通过」。
 * 测试里先落一条 PENDING 记录再改写为 VERIFIED，核验流程本身另有专门用例。
 */
async function grantIdentity(nickname: string, idSuffix: string) {
  const { encryptIdentity, identityDigest } = await import("../src/crypto/pii.ts");
  const idNumber = `33010619900101${idSuffix}`;
  await h.sql(
    `INSERT INTO lender_identities (user_id, legal_name_ciphertext, id_number_ciphertext, id_number_digest, state)
     SELECT id, $2, $3, $4, 'VERIFIED' FROM users WHERE nickname=$1
     ON CONFLICT (user_id) DO UPDATE SET state='VERIFIED', reviewed_at=now()`,
    [nickname, encryptIdentity("测试用户"), encryptIdentity(idNumber), identityDigest(idNumber)],
  );
}

async function uploadFourPhotos(client: ReturnType<Harness["client"]>) {
  const ids: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    const result = await rawUpload(client, pngBuffer, "image/png");
    assert.equal(result.status, 201, JSON.stringify(result.body));
    ids.push(result.body.data.assetId);
  }
  return ids;
}

function completeDraft(assetIds: string[]) {
  return {
    title: "月光缎面主纱",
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
    photoAssetIds: assetIds,
  };
}

it("AC-019 伪装成 JPG 的脚本被拒绝，SVG 被拒绝", async () => {
  const client = h.client();
  await client.login(h.phone(), "上传用户");
  await grantIdentity("上传用户", "0005");
  const fake = Buffer.from("<?php system($_GET['c']); ?>", "utf8");
  const result = await rawUpload(client, fake, "image/jpeg");
  assert.equal(result.status, 422);
  assert.equal(result.body.error.code, "VALIDATION_FAILED");

  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  const svgResult = await rawUpload(client, svg, "image/svg+xml");
  assert.equal(svgResult.status, 422);
});

it("AC-020 上传带 EXIF 的图片后衍生图不含定位信息", async () => {
  const client = h.client();
  await client.login(h.phone(), "EXIF用户");
  await grantIdentity("EXIF用户", "0006");
  const result = await rawUpload(client, jpegWithExif, "image/jpeg");
  assert.equal(result.status, 201, JSON.stringify(result.body));
  const assetId = result.body.data.assetId;
  const asset = await h.sql(`SELECT object_key, processed_key FROM assets WHERE id=$1`, [assetId]);
  const processedPath = `${process.cwd()}/var/uploads/${asset.rows[0].processed_key}`;
  const meta = await sharp(processedPath).metadata();
  assert.equal(meta.exif, undefined);
  assert.equal(meta.orientation, undefined);
});

it("AC-021 不能引用他人 assetId 发布", async () => {
  const alice = h.client();
  const bob = h.client();
  await alice.login(h.phone(), "甲上传");
  await bob.login(h.phone(), "乙上传");
  await grantIdentity("甲上传", "0007");
  await grantIdentity("乙上传", "0008");
  const alicePhotos = await uploadFourPhotos(alice);

  const created = await bob.post("/api/v1/dresses", {}, { csrf: await bob.me() });
  assert.equal(created.status, 201);
  const dressId = created.body.data.dressId;
  const patched = await bob.patch(
    `/api/v1/dresses/${dressId}/draft`,
    { expectedVersion: created.body.data.version, ...completeDraft(alicePhotos) },
    { csrf: await bob.me() },
  );
  assert.equal(patched.status, 404);
  assert.equal(patched.body.error.code, "ASSET_NOT_OWNED");
});

it("AC-018 缺图或价值低于押金时送审被拒绝，不产生待审版本", async () => {
  const client = h.client();
  await client.login(h.phone(), "缺项用户");
  const csrf = await client.me();
  await grantIdentity("缺项用户", "0009");
  const created = await client.post("/api/v1/dresses", {}, { csrf });
  const dressId = created.body.data.dressId;
  const photos = await uploadFourPhotos(client);
  const body = completeDraft(photos);
  const patched = await client.patch(
    `/api/v1/dresses/${dressId}/draft`,
    { expectedVersion: created.body.data.version, ...body, photoAssetIds: photos.slice(0, 2) },
    { csrf },
  );
  assert.equal(patched.status, 200);
  const submit = await client.post(
    `/api/v1/dresses/${dressId}/submit`,
    {
      expectedVersion: patched.body.data.version,
      policyVersion: "v1-draft",
      declarations: { ownsRightToLend: true, photoAuthorized: true, informationTrue: true, acceptsRules: true },
    },
    { csrf },
  );
  assert.equal(submit.status, 422);
  assert.ok(submit.body.error.fieldErrors.photoAssetIds);
  const pending = await h.sql(`SELECT count(*)::int AS n FROM dress_revisions WHERE review_state='PENDING'`);
  const beforeCount = pending.rows[0].n;

  // 价值低于押金
  const lower = await client.patch(
    `/api/v1/dresses/${dressId}/draft`,
    { expectedVersion: patched.body.data.version, photoAssetIds: photos, agreedValueFen: 10000 },
    { csrf },
  );
  const submit2 = await client.post(
    `/api/v1/dresses/${dressId}/submit`,
    {
      expectedVersion: lower.body.data.version,
      policyVersion: "v1-draft",
      declarations: { ownsRightToLend: true, photoAuthorized: true, informationTrue: true, acceptsRules: true },
    },
    { csrf },
  );
  assert.equal(submit2.status, 422);
  assert.ok(submit2.body.error.fieldErrors.depositFen);
  const after = await h.sql(`SELECT count(*)::int AS n FROM dress_revisions WHERE review_state='PENDING'`);
  assert.equal(after.rows[0].n, beforeCount);
});

it("AC-017 草稿持久化：重新登录换设备仍能读取字段与图片", async () => {
  const owner = h.client();
  const phone = h.phone();
  await owner.login(phone, "草稿用户");
  const csrf = await owner.me();
  await grantIdentity("草稿用户", "0001");
  const created = await owner.post("/api/v1/dresses", {}, { csrf });
  const dressId = created.body.data.dressId;
  const photos = await uploadFourPhotos(owner);
  const patched = await owner.patch(
    `/api/v1/dresses/${dressId}/draft`,
    { expectedVersion: created.body.data.version, ...completeDraft(photos) },
    { csrf },
  );
  assert.equal(patched.status, 200);

  const otherDevice = h.client();
  await h.expireOtpCooldown(phone);
  await otherDevice.login(phone, "草稿用户");
  const draft = await otherDevice.get(`/api/v1/dresses/${dressId}/draft`);
  assert.equal(draft.status, 200);
  assert.equal(draft.body.data.draft.title, "月光缎面主纱");
  assert.equal(draft.body.data.draft.photoAssetIds.length, 4);
  const assetFiles = await h.sql(`SELECT count(*)::int AS n FROM assets WHERE state='READY' AND id = ANY($1::uuid[])`, [
    draft.body.data.draft.photoAssetIds,
  ]);
  assert.equal(assetFiles.rows[0].n, 4);
});

it("AC-022/AC-023 送审不公开；退回后带原因且可重新送审", async () => {
  const owner = h.client();
  const phone = h.phone();
  await owner.login(phone, "待审用户");
  const csrf = await owner.me();
  await grantIdentity("待审用户", "0002");
  const created = await owner.post("/api/v1/dresses", {}, { csrf });
  const dressId = created.body.data.dressId;
  const photos = await uploadFourPhotos(owner);
  const patched = await owner.patch(
    `/api/v1/dresses/${dressId}/draft`,
    { expectedVersion: created.body.data.version, ...completeDraft(photos) },
    { csrf },
  );
  const submit = await owner.post(
    `/api/v1/dresses/${dressId}/submit`,
    {
      expectedVersion: patched.body.data.version,
      policyVersion: "v1-draft",
      declarations: { ownsRightToLend: true, photoAuthorized: true, informationTrue: true, acceptsRules: true },
    },
    { csrf },
  );
  assert.equal(submit.status, 200);
  assert.equal(submit.body.data.reviewState, "PENDING");

  // 未审核不开放申请
  const publishAttempt = await owner.post(
    `/api/v1/dresses/${dressId}/publication`,
    { expectedVersion: submit.body.data.version, acceptingRequests: true },
    { csrf },
  );
  assert.equal(publishAttempt.status, 409);

  // 审核员退回
  const pending = await reviewer.get("/api/v1/admin/dress-revisions/pending");
  const target = pending.body.data.items.find((item: { dressId: string }) => item.dressId === dressId);
  assert.ok(target, "待审列表应含该版本");
  const review = await reviewer.post(
    `/api/v1/admin/dress-revisions/${target.id}/review`,
    { decision: "REJECT", reason: "尺寸信息需要更清晰的实测说明" },
    { csrf: await reviewer.me() },
  );
  assert.equal(review.status, 200);
  const own = await owner.get("/api/v1/me/dresses");
  const mine = own.body.data.items.find((item: { id: string }) => item.id === dressId);
  assert.equal(mine.draftState, "REJECTED");
  assert.match(mine.draftReason, /尺寸/);

  // 修改后可再次送审
  const draft = await owner.get(`/api/v1/dresses/${dressId}/draft`);
  assert.match(draft.body.data.lastRejectReason, /尺寸/, "改稿前应带上次退回原因");
  const revised = await owner.patch(
    `/api/v1/dresses/${dressId}/draft`,
    { expectedVersion: draft.body.data.version, story: `${completeDraft(photos).story} 已补充实测数据。` },
    { csrf },
  );
  // 退回后保存会派生新草稿（旧版本留档），新草稿本身没有原因，原因仍要能从接口拿到，
  // 否则用户刷新一次编辑页就再也看不到「为什么被退」。
  const afterEdit = await owner.get(`/api/v1/dresses/${dressId}/draft`);
  assert.equal(afterEdit.body.data.draft.reviewState, "DRAFT");
  assert.match(afterEdit.body.data.lastRejectReason, /尺寸/, "派生草稿后仍应返回上次退回原因");
  const resubmit = await owner.post(
    `/api/v1/dresses/${dressId}/submit`,
    {
      expectedVersion: revised.body.data.version,
      policyVersion: "v1-draft",
      declarations: { ownsRightToLend: true, photoAuthorized: true, informationTrue: true, acceptsRules: true },
    },
    { csrf },
  );
  assert.equal(resubmit.status, 200);
  const afterResubmit = await owner.get(`/api/v1/dresses/${dressId}/draft`);
  assert.equal(afterResubmit.body.data.lastRejectReason, null, "重新送审后不应再提示上一版被退回");
  const history = await h.sql(`SELECT review_state FROM dress_revisions WHERE dress_id=$1 ORDER BY revision_no`, [
    dressId,
  ]);
  assert.ok(history.rows.some((row: { review_state: string }) => row.review_state === "REJECTED"));
});

it("审核通过后可开放申请；所有者不能审核自己的礼服", async () => {
  const owner = h.client();
  const phone = h.phone();
  await owner.login(phone, "自审用户");
  const csrf = await owner.me();
  await grantIdentity("自审用户", "0003");
  const created = await owner.post("/api/v1/dresses", {}, { csrf });
  const dressId = created.body.data.dressId;
  const photos = await uploadFourPhotos(owner);
  const patched = await owner.patch(
    `/api/v1/dresses/${dressId}/draft`,
    { expectedVersion: created.body.data.version, ...completeDraft(photos) },
    { csrf },
  );
  const submit = await owner.post(
    `/api/v1/dresses/${dressId}/submit`,
    {
      expectedVersion: patched.body.data.version,
      policyVersion: "v1-draft",
      declarations: { ownsRightToLend: true, photoAuthorized: true, informationTrue: true, acceptsRules: true },
    },
    { csrf },
  );
  const revisionId = (await h.sql(`SELECT id FROM dress_revisions WHERE dress_id=$1`, [dressId])).rows[0].id;

  // 给所有者临时审核角色，验证本人回避。
  await h.sql(`INSERT INTO staff_roles (user_id, role) SELECT id, 'REVIEWER' FROM users WHERE nickname='自审用户'`);
  await h.sql(
    `INSERT INTO staff_mfa (user_id, encrypted_secret, verified_at) SELECT id, 'x', now() FROM users WHERE nickname='自审用户'`,
  );
  await h.assureStaff("自审用户");
  const selfReview = await owner.post(
    `/api/v1/admin/dress-revisions/${revisionId}/review`,
    { decision: "APPROVE" },
    { csrf },
  );
  assert.equal(selfReview.status, 403);

  await h.sql(`UPDATE staff_roles SET revoked_at=now() WHERE user_id=(SELECT id FROM users WHERE nickname='自审用户')`);
  const pending = await reviewer.get("/api/v1/admin/dress-revisions/pending");
  const target = pending.body.data.items.find((item: { id: string }) => item.id === revisionId);
  const approve = await reviewer.post(
    `/api/v1/admin/dress-revisions/${target.id}/review`,
    { decision: "APPROVE" },
    { csrf: await reviewer.me() },
  );
  assert.equal(approve.status, 200);

  // 审核通过会推进礼服版本，客户端需按最新版本操作。
  const afterApprove = await owner.get("/api/v1/me/dresses");
  const latest = afterApprove.body.data.items.find((item: { id: string }) => item.id === dressId);
  assert.ok(latest);
  const publish = await owner.post(
    `/api/v1/dresses/${dressId}/publication`,
    { expectedVersion: latest.version, acceptingRequests: true },
    { csrf },
  );
  assert.equal(publish.status, 200);
  const photosPublic = await h.sql(`SELECT count(*)::int AS n FROM assets WHERE visibility='PUBLIC_DERIVATIVE' AND id = ANY($1::uuid[])`, [
    photos,
  ]);
  assert.equal(photosPublic.rows[0].n, 4);
});

it("未登录不能读取草稿或审核接口", async () => {
  const anon = h.client();
  const draft = await anon.get("/api/v1/dresses/00000000-0000-0000-0000-000000000000/draft");
  assert.equal(draft.status, 401);
  const admin = await anon.get("/api/v1/admin/dress-revisions/pending");
  assert.equal(admin.status, 401);
  const upload = await rawUpload(anon, pngBuffer, "image/png");
  assert.equal(upload.status, 401);
});

it("出借人实名：未登记不能发布/传图，登记待审仍拦住，通过后放行", async () => {
  const lender = h.client();
  const lenderPhone = h.phone();
  await lender.login(lenderPhone, "实名出借人");
  const csrf = await lender.me();

  // 未登录之外的硬性前置：实名未登记时不能建草稿，也不能上传礼服照片。
  const before = await lender.get("/api/v1/me/identity");
  assert.equal(before.status, 200);
  assert.equal(before.body.data.state, "NONE");
  const blockedCreate = await lender.post("/api/v1/dresses", {}, { csrf });
  assert.equal(blockedCreate.status, 403);
  assert.equal(blockedCreate.body.error.code, "IDENTITY_REQUIRED");
  const blockedUpload = await rawUpload(lender, pngBuffer, "image/png");
  assert.equal(blockedUpload.status, 403);
  assert.equal(blockedUpload.body.error.code, "IDENTITY_REQUIRED");

  // 提交实名：只回脱敏信息，绝不回明文证件号。
  const submitted = await lender.post(
    "/api/v1/me/identity",
    { legalName: "王小明", idNumber: "330106199203041234" },
    { csrf },
  );
  assert.equal(submitted.status, 201);
  assert.equal(submitted.body.data.state, "PENDING");
  assert.equal(submitted.body.data.nameMasked, "王**");
  assert.match(submitted.body.data.idNumberMasked, /^3301\*+1234$/);
  assert.equal(JSON.stringify(submitted.body.data).includes("330106199203041234"), false, "响应不能含明文证件号");

  // 待审期间仍然不能发布。
  const pendingCreate = await lender.post("/api/v1/dresses", {}, { csrf });
  assert.equal(pendingCreate.status, 403);

  // 同一证件号不能被第二个账号登记。
  const other = h.client();
  await other.login(h.phone(), "撞号用户");
  const otherCsrf = await other.me();
  const duplicate = await other.post(
    "/api/v1/me/identity",
    { legalName: "李雷", idNumber: "330106199203041234" },
    { csrf: otherCsrf },
  );
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.error.code, "IDENTITY_CONFLICT");

  // 核验通过后可以发布，且已通过的信息不允许自行修改。
  await h.sql(`UPDATE lender_identities SET state='VERIFIED' WHERE user_id=(SELECT id FROM users WHERE nickname='实名出借人')`);
  const created = await lender.post("/api/v1/dresses", {}, { csrf });
  assert.equal(created.status, 201);
  const relock = await lender.post("/api/v1/me/identity", { legalName: "王小明", idNumber: "330106199203045678" }, { csrf });
  assert.equal(relock.status, 409);
  assert.equal(relock.body.error.code, "IDENTITY_LOCKED");

  // 执法口径：明文只存在密文列里，库里查不到证件号。
  const stored = await h.sql(
    `SELECT legal_name_ciphertext, id_number_ciphertext FROM lender_identities
      WHERE user_id=(SELECT id FROM users WHERE nickname='实名出借人')`,
  );
  assert.equal(JSON.stringify(stored.rows[0]).includes("330106199203041234"), false, "库里不能存明文");
});

it("未送审的草稿可以删除；已发布过的礼服只能归档", async () => {
  const owner = h.client();
  const ownerPhone = h.phone();
  await owner.login(ownerPhone, "删稿用户");
  const csrf = await owner.me();
  await grantIdentity("删稿用户", "0004");

  // 空白草稿（/lend/new 点进来就会创建）必须能清掉，否则「我的出借」会一直堆着。
  const created = await owner.post("/api/v1/dresses", {}, { csrf });
  const removed = await owner.delete(`/api/v1/dresses/${created.body.data.dressId}`, { csrf });
  assert.equal(removed.status, 200);
  const gone = await owner.get(`/api/v1/dresses/${created.body.data.dressId}/draft`);
  assert.equal(gone.status, 404);
  const revisions = await h.sql(`SELECT count(*)::int AS n FROM dress_revisions WHERE dress_id=$1`, [
    created.body.data.dressId,
  ]);
  assert.equal(revisions.rows[0].n, 0, "删除礼服应级联清掉草稿版本");

  // 别人不能删我的草稿。
  const otherCreated = await owner.post("/api/v1/dresses", {}, { csrf });
  const intruder = h.client();
  await intruder.login(h.phone(), "入侵者");
  const intruderCsrf = await intruder.me();
  const denied = await intruder.delete(`/api/v1/dresses/${otherCreated.body.data.dressId}`, { csrf: intruderCsrf });
  assert.equal(denied.status, 404);

  // 已审礼服不能删除，只能归档。
  const photos = await uploadFourPhotos(owner);
  const patched = await owner.patch(
    `/api/v1/dresses/${otherCreated.body.data.dressId}/draft`,
    { expectedVersion: otherCreated.body.data.version, ...completeDraft(photos) },
    { csrf },
  );
  assert.equal(patched.status, 200);
  const submitted = await owner.post(
    `/api/v1/dresses/${otherCreated.body.data.dressId}/submit`,
    {
      expectedVersion: patched.body.data.version,
      policyVersion: "v1-draft",
      declarations: { ownsRightToLend: true, photoAuthorized: true, informationTrue: true, acceptsRules: true },
    },
    { csrf },
  );
  assert.equal(submitted.status, 200);
  const pending = await reviewer.get("/api/v1/admin/dress-revisions/pending");
  const target = pending.body.data.items.find(
    (item: { dressId: string }) => item.dressId === otherCreated.body.data.dressId,
  );
  const approved = await reviewer.post(
    `/api/v1/admin/dress-revisions/${target.id}/review`,
    { decision: "APPROVE" },
    { csrf: await reviewer.me() },
  );
  assert.equal(approved.status, 200);
  const blocked = await owner.delete(`/api/v1/dresses/${otherCreated.body.data.dressId}`, { csrf });
  assert.equal(blocked.status, 409, "已发布过的礼服不能删除");
});
