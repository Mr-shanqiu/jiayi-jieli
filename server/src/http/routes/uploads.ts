import { Router } from "express";
import { z } from "zod";
import { sendData } from "../respond.ts";
import { AppError } from "../errors.ts";
import { requireAuth } from "../middleware/auth.ts";
import { assertLenderVerified } from "../../services/identity.ts";
import { createUpload, getAsset, canViewOriginal, readAssetFile, deleteAsset } from "../../services/assets.ts";
import { ASSET_PURPOSES } from "../../../../shared/enums.ts";
import { writeAudit } from "../../services/audit.ts";
import { query } from "../../db/client.ts";

/**
 * 上传接口使用原始字节提交（application/octet-stream 或图片 MIME），
 * 声明 MIME 只作预检；真实格式由服务端解码判定。
 * 前端通过 fetch 直接 POST ArrayBuffer，失败可重试。
 */
export const uploadsRouter: Router = Router();

const purposeSchema = z.enum(ASSET_PURPOSES);

uploadsRouter.post("/uploads", requireAuth, async (req, res) => {
  const purpose = purposeSchema.parse(req.query.purpose ?? req.body?.purpose);
  // 礼服照片只服务于「发布」，因此在上传前就要求登录（requireAuth）且实名已通过，
  // 避免用户填完五步表单才在最后一步被拦下。
  if (purpose === "DRESS") await assertLenderVerified(req.auth!.user.id);
  const declaredMime = req.get("content-type") ?? "";
  const chunks: Buffer[] = [];
  let total = 0;
  const max = 10 * 1024 * 1024 + 1024;
  for await (const chunk of req) {
    total += (chunk as Buffer).length;
    if (total > max) throw new AppError("VALIDATION_FAILED", { message: "图片不能超过 10MB。" });
    chunks.push(chunk as Buffer);
  }
  const bytes = Buffer.concat(chunks);
  const result = await createUpload({
    ownerId: req.auth!.user.id,
    purpose,
    declaredMime: declaredMime.split(";")[0]!.trim(),
    bytes,
    requestId: req.requestId,
  });
  sendData(res, result, 201);
});

uploadsRouter.get("/uploads/:id", requireAuth, async (req, res) => {
  const asset = await getAsset(String(req.params.id));
  if (!asset) throw new AppError("RESOURCE_NOT_FOUND");
  if (!canViewOriginal(asset, req.auth!.user.id)) throw new AppError("RESOURCE_NOT_FOUND");
  sendData(res, {
    id: asset.id,
    state: asset.state,
    width: asset.width,
    height: asset.height,
    url: asset.processed_key ? `/api/v1/uploads/${asset.id}/file` : null,
    visibility: asset.visibility,
  });
});

/**
 * 文件下载：
 * - 作者本人可读取处理后的衍生图；
 * - 公开礼服图由公开目录单独授权（T-06），这里不放行匿名；
 * - 原始文件永不通过普通 URL 暴露。
 */
uploadsRouter.get("/uploads/:id/file", async (req, res) => {
  const asset = await getAsset(String(req.params.id));
  if (!asset || asset.state !== "READY") throw new AppError("RESOURCE_NOT_FOUND");
  const isOwner = req.auth?.user.id === asset.owner_id;
  const isPublicDressPhoto =
    asset.visibility === "PUBLIC_DERIVATIVE" &&
    (
      await query(
        `SELECT 1 FROM dress_revisions dr
         JOIN dresses d ON d.approved_revision_id = dr.id
         WHERE d.archived_at IS NULL AND dr.review_state='APPROVED' AND $1 = ANY(dr.photo_asset_ids)
         LIMIT 1`,
        [asset.id],
      )
    ).rowCount === 1;
  if (!isOwner && !isPublicDressPhoto) throw new AppError("RESOURCE_NOT_FOUND");
  const file = await readAssetFile(asset.id, { processed: true });
  res.setHeader("content-type", file.contentType);
  res.setHeader("cache-control", isPublicDressPhoto ? "public, max-age=3600" : "private, max-age=300");
  file.stream.pipe(res);
});

uploadsRouter.delete("/uploads/:id", requireAuth, async (req, res) => {
  await deleteAsset(String(req.params.id), req.auth!.user.id);
  await writeAudit({
    actorId: req.auth!.user.id,
    actorType: "USER",
    action: "ASSET_DELETED",
    resourceType: "asset",
    resourceId: String(req.params.id),
    requestId: req.requestId,
  });
  sendData(res, { deleted: true });
});
