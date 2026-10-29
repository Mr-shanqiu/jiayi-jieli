import sharp from "sharp";
import { readFile } from "node:fs/promises";
import { getConfig } from "../config.ts";
import { withTransaction, query } from "../db/client.ts";
import { createUpload } from "../services/assets.ts";
import { createDraftUserForDemo } from "./demo-helpers.ts";

/**
 * 仅开发/测试环境的“真实流程演示数据”。
 *
 * 它与原型里的硬编码示例不同：礼服由真实账号走完“上传→草稿→送审→审核→开放申请”，
 * 图片经过真实 sharp 处理，因此可以作为视觉验收与流程验收的对象。
 * - 生产环境直接拒绝；
 * - 每件礼服在名称里明确标注“演示”，不会伪装成真实库存；
 * - 不写入虚构的接力次数、评价或成功案例。
 */

const PHOTOS = [
  { file: "white-gown.webp", title: "月光缎面主纱（演示）", nickname: "演示衣主·白", category: "WEDDING_DRESS" },
  { file: "red-gown.webp", title: "锦绣如意嫁衣（演示）", nickname: "演示衣主·红", category: "CHINESE_BRIDAL" },
  { file: "champagne-gown.webp", title: "香槟花影礼服（演示）", nickname: "演示衣主·香", category: "TOAST_DRESS" },
];

const BASE_DRAFT = {
  cityCode: "330100",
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

async function main(): Promise<void> {
  const config = getConfig();
  if (config.isProduction) throw new Error("演示数据禁止写入生产环境");

  const reviewerPhone = process.env.DEMO_REVIEWER_PHONE;
  if (!reviewerPhone) {
    console.log("未设置 DEMO_REVIEWER_PHONE，跳过演示数据。");
    return;
  }

  const reviewer = await query<{ id: string }>(`SELECT id FROM users WHERE nickname='演示审核员' LIMIT 1`);
  let reviewerId = reviewer.rows[0]?.id;
  if (!reviewerId) {
    reviewerId = await createDraftUserForDemo(reviewerPhone, "演示审核员");
  }
  await query(
    `INSERT INTO staff_roles (user_id, role)
     SELECT $1,'REVIEWER' WHERE NOT EXISTS (
       SELECT 1 FROM staff_roles WHERE user_id=$1 AND role='REVIEWER' AND revoked_at IS NULL
     )`,
    [reviewerId],
  );
  await query(
    `INSERT INTO staff_mfa (user_id, encrypted_secret, verified_at)
     SELECT $1,'demo-not-a-real-secret',now()
     WHERE NOT EXISTS (SELECT 1 FROM staff_mfa WHERE user_id=$1)`,
    [reviewerId],
  );

  for (const [index, item] of PHOTOS.entries()) {
    const existing = await query<{ id: string }>(
      `SELECT d.id FROM dresses d JOIN dress_revisions r ON r.id=d.approved_revision_id WHERE r.title=$1`,
      [item.title],
    );
    if (existing.rowCount) {
      console.log(`已存在：${item.title}`);
      continue;
    }
    const ownerId = await createDraftUserForDemo(
      `1990000${String(7000 + index).slice(-4)}`,
      item.nickname,
    );
    const imageRoot = process.env.DEMO_IMAGE_DIR ?? "../website/public/images";
    const bytes = await readFile(`${imageRoot}/${item.file}`);
    const photoIds: string[] = [];
    for (let copy = 0; copy < 4; copy += 1) {
      // 同一张图多份副本，满足“至少 4 张实拍”的发布要求；内容仍为真实图片处理链路。
      const upload = await createUpload({
        ownerId,
        purpose: "DRESS",
        declaredMime: "image/webp",
        bytes: await sharp(bytes).resize(1200, 1600, { fit: "cover" }).webp().toBuffer(),
      });
      photoIds.push(upload.assetId);
    }

    const dress = await withTransaction(async (client) => {
      const inserted = await client.query<{ id: string; version: string }>(
        `INSERT INTO dresses (owner_id, accepting_requests) VALUES ($1,false) RETURNING id, version`,
        [ownerId],
      );
      const dressId = inserted.rows[0]!.id;
      const revision = await client.query<{ id: string; version: string }>(
        `INSERT INTO dress_revisions
          (dress_id, revision_no, title, category, city_code, story, size_labels, measurements_json,
           condition_json, accessories_json, cleaning_cap_fen, deposit_fen, agreed_value_fen,
           cleaning_instructions, delivery_methods, photo_asset_ids, review_state, submitted_at)
         VALUES ($1,1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'PENDING',now())
         RETURNING id, version`,
        [
          dressId,
          item.title,
          item.category,
          BASE_DRAFT.cityCode,
          "这是一件用于流程与视觉验收的演示礼服：图片与信息由开发环境生成，经过真实上传与审核流程。正式运营前会替换为已核验的衣主真实礼服，请不要把它当作可借用的真实库存。",
          BASE_DRAFT.sizeLabels,
          JSON.stringify(BASE_DRAFT.measurements),
          JSON.stringify(BASE_DRAFT.condition),
          JSON.stringify(BASE_DRAFT.accessories),
          BASE_DRAFT.cleaningCapFen,
          BASE_DRAFT.depositFen,
          BASE_DRAFT.agreedValueFen,
          BASE_DRAFT.cleaningInstructions,
          BASE_DRAFT.deliveryMethods,
          photoIds,
        ],
      );
      await client.query(`UPDATE dresses SET draft_revision_id=$2 WHERE id=$1`, [dressId, revision.rows[0]!.id]);
      return { dressId, revisionId: revision.rows[0]!.id };
    });

    // 审核（走与后台相同的状态变化，不直接改标志）。
    await withTransaction(async (client) => {
      await client.query(
        `UPDATE dress_revisions SET review_state='APPROVED', reviewer_id=$2, reviewed_at=now() WHERE id=$1`,
        [dress.revisionId, reviewerId],
      );
      await client.query(
        `UPDATE dresses SET approved_revision_id=$2, draft_revision_id=NULL, accepting_requests=true, version=version+1 WHERE id=$1`,
        [dress.dressId, dress.revisionId],
      );
      await client.query(
        `UPDATE assets SET visibility='PUBLIC_DERIVATIVE', updated_at=now() WHERE id = ANY($1::uuid[])`,
        [photoIds],
      );
      await client.query(
        `INSERT INTO featured_dresses (dress_id, sort_order) VALUES ($1,$2) ON CONFLICT (dress_id) DO UPDATE SET sort_order=$2`,
        [dress.dressId, index],
      );
    });
    console.log(`已创建演示礼服：${item.title}`);
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
