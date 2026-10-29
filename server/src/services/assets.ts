import { randomUUID } from "node:crypto";
import { query, withTransaction } from "../db/client.ts";
import { AppError } from "../http/errors.ts";
import { inspectAndProcess, makeThumbnail, objectPath, readObjectStream, removeObject } from "../providers/storage.ts";
import { writeAudit } from "./audit.ts";
import { ASSET_PURPOSES, type AssetPurpose } from "../../../shared/enums.ts";

/**
 * 文件服务：上传票据 → 校验处理 → 私有原图 + 公开衍生图。
 * 下载必须经过授权函数；对象 key 由服务端生成，客户端无法猜测。
 */

export async function createUpload(input: {
  ownerId: string;
  purpose: AssetPurpose;
  declaredMime: string;
  bytes: Buffer;
  resourceId?: string | null;
  requestId?: string;
}): Promise<{ assetId: string; state: string }> {
  if (!ASSET_PURPOSES.includes(input.purpose)) throw new AppError("VALIDATION_FAILED");
  const assetId = randomUUID();
  const inserted = await query<{ id: string }>(
    `INSERT INTO assets (id, owner_id, purpose, object_key, mime_declared, state, linked_resource_type, linked_resource_id)
     VALUES ($1,$2,$3,$4,$5,'PROCESSING',$6,$7) RETURNING id`,
    [assetId, input.ownerId, input.purpose, `${input.ownerId}/${assetId}.original`, input.declaredMime, null, input.resourceId ?? null],
  );
  try {
    const processed = await inspectAndProcess({
      ownerId: input.ownerId,
      declaredMime: input.declaredMime,
      originalBytes: input.bytes,
    });
    await query(
      `UPDATE assets SET object_key=$2, processed_key=$3, mime_detected=$4, bytes=$5, width=$6, height=$7,
        sha256=$8, state='READY', updated_at=now() WHERE id=$1`,
      [assetId, processed.objectKey, processed.processedKey, processed.mimeDetected, input.bytes.length, processed.width, processed.height, processed.sha256],
    );
    await makeThumbnail(processed.processedKey).catch(() => null);
    await writeAudit(
      { actorId: input.ownerId, actorType: "USER", action: "ASSET_UPLOADED", resourceType: "asset", resourceId: assetId, requestId: input.requestId },
    );
    return { assetId, state: "READY" };
  } catch (error) {
    await query(
      `UPDATE assets SET state='REJECTED', rejection_reason=$2, updated_at=now() WHERE id=$1`,
      [assetId, (error as Error).message.slice(0, 200)],
    );
    throw error instanceof AppError
      ? error
      : new AppError("VALIDATION_FAILED", { message: (error as Error).message });
  }
}

export async function getAsset(assetId: string) {
  const result = await query<{
    id: string;
    owner_id: string;
    purpose: string;
    object_key: string;
    processed_key: string | null;
    state: string;
    visibility: string;
    width: number | null;
    height: number | null;
  }>(`SELECT * FROM assets WHERE id=$1`, [assetId]);
  return result.rows[0] ?? null;
}

/** 作者本人可看；公开衍生图对任何人可看；其他情况必须在调用方显式授权。 */
export function canViewOriginal(asset: { owner_id: string; state: string }, viewerId: string | null): boolean {
  return !!viewerId && viewerId === asset.owner_id && asset.state === "READY";
}

export async function readAssetFile(assetId: string, opts: { processed: boolean }) {
  const asset = await getAsset(assetId);
  if (!asset || asset.state !== "READY") throw new AppError("RESOURCE_NOT_FOUND");
  const key = opts.processed ? asset.processed_key : asset.object_key;
  if (!key) throw new AppError("RESOURCE_NOT_FOUND");
  return { stream: readObjectStream(key), key, contentType: opts.processed ? "image/webp" : (asset as any).mime_detected ?? "application/octet-stream" };
}

export async function deleteAsset(assetId: string, ownerId: string): Promise<void> {
  await withTransaction(async (client) => {
    const result = await client.query<{ object_key: string; processed_key: string | null; owner_id: string }>(
      `SELECT object_key, processed_key, owner_id FROM assets WHERE id=$1 FOR UPDATE`,
      [assetId],
    );
    const asset = result.rows[0];
    if (!asset || asset.owner_id !== ownerId) throw new AppError("RESOURCE_NOT_FOUND");
    const referenced = await client.query(
      `SELECT 1 FROM dress_revisions WHERE $1 = ANY(photo_asset_ids) AND review_state IN ('PENDING','APPROVED') LIMIT 1`,
      [assetId],
    );
    if (referenced.rowCount) throw new AppError("ORDER_STATE_CONFLICT", { message: "图片已被使用的发布版本引用，不能删除。" });
    await client.query(`DELETE FROM assets WHERE id=$1`, [assetId]);
    if (asset.processed_key) await removeObject(asset.processed_key).catch(() => undefined);
    await removeObject(asset.processed_key?.replace(/\.webp$/, "-720.webp") ?? "").catch(() => undefined);
    await removeObject(asset.object_key).catch(() => undefined);
  });
}

/** 事务内把上传绑定到礼服版本，避免出现“引用已删图片”。 */
export async function assertAssetsReadyOwned(
  client: import("pg").PoolClient,
  assetIds: string[],
  ownerId: string,
): Promise<{ id: string; processed_key: string }[]> {
  if (assetIds.length === 0) return [];
  const result = await client.query<{ id: string; processed_key: string | null; owner_id: string; state: string }>(
    `SELECT id, processed_key, owner_id, state FROM assets WHERE id = ANY($1::uuid[])`,
    [assetIds],
  );
  if (result.rowCount !== assetIds.length) throw new AppError("ASSET_NOT_OWNED", { message: "图片不存在或已被删除。" });
  for (const row of result.rows) {
    if (row.owner_id !== ownerId) throw new AppError("ASSET_NOT_OWNED", { message: "不能引用他人的图片。" });
    if (row.state !== "READY") throw new AppError("ASSET_NOT_READY", { message: "图片仍在处理，请稍后再提交。" });
  }
  return result.rows.map((row) => ({ id: row.id, processed_key: row.processed_key! }));
}

export { objectPath };
