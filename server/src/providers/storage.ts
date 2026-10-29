import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, writeFile, unlink } from "node:fs/promises";
import path from "node:path";
import sharp, { type Metadata } from "sharp";
import { getConfig } from "../config.ts";

/**
 * 本地文件适配器。生产替换为 S3 兼容对象存储时，只替换本模块的四个方法；
 * 业务只通过 asset id 引用，不暴露对象 key。
 */
export interface StoredObject {
  key: string;
  bytes: number;
  sha256: string;
}

const MAX_BYTES = 10 * 1024 * 1024;
const MAX_PIXELS = 40_000_000;
const ALLOWED_MIME = new Set(["image/jpeg", "image/png", "image/webp"]);

export class UploadRejected extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function uploadRoot(): string {
  return path.resolve(process.cwd(), getConfig().UPLOAD_DIR);
}

function safeKey(key: string): string {
  if (!/^[0-9a-f-]{36}\/[a-z0-9._-]+$/i.test(key) || key.includes("..")) {
    throw new UploadRejected("RESOURCE_NOT_FOUND", "文件不存在");
  }
  return key;
}

export function objectPath(key: string): string {
  return path.join(uploadRoot(), safeKey(key));
}

export async function writeObject(key: string, data: Buffer): Promise<StoredObject> {
  const target = objectPath(key);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, data);
  return { key, bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") };
}

export function readObjectStream(key: string): ReturnType<typeof createReadStream> {
  return createReadStream(objectPath(key));
}

export async function removeObject(key: string): Promise<void> {
  await unlink(objectPath(key)).catch(() => undefined);
}

/**
 * 校验并处理上传：
 * 1) 声明大小/类型只是预检，真正的判断来自字节魔数与解码结果；
 * 2) 限制像素数防止压缩炸弹；
 * 3) 统一重新编码为 WebP，EXIF/ICC/定位信息在重新编码时被丢弃。
 */
export async function inspectAndProcess(input: {
  ownerId: string;
  declaredMime: string;
  originalBytes: Buffer;
}): Promise<{
  objectKey: string;
  processedKey: string;
  mimeDetected: string;
  width: number;
  height: number;
  sha256: string;
}> {
  if (input.originalBytes.length === 0) {
    throw new UploadRejected("VALIDATION_FAILED", "文件为空，请重新选择。");
  }
  if (input.originalBytes.length > MAX_BYTES) {
    throw new UploadRejected("VALIDATION_FAILED", "图片不能超过 10MB。");
  }

  let metadata: Metadata;
  try {
    metadata = await sharp(input.originalBytes, { failOn: "error", limitInputPixels: MAX_PIXELS }).metadata();
  } catch {
    throw new UploadRejected("VALIDATION_FAILED", "无法读取该图片，请使用 JPG、PNG 或 WebP。");
  }
  const detected = mimeFromMetadata(metadata.format);
  if (!detected || !ALLOWED_MIME.has(detected)) {
    throw new UploadRejected("VALIDATION_FAILED", "仅支持 JPG、PNG、WebP 图片。");
  }
  if (input.declaredMime && detected !== input.declaredMime) {
    throw new UploadRejected("VALIDATION_FAILED", "文件内容与声明格式不一致，请重新选择。");
  }
  const width = metadata.width ?? 0;
  const height = metadata.height ?? 0;
  if (width * height > MAX_PIXELS) {
    throw new UploadRejected("VALIDATION_FAILED", "图片像素过大，请压缩后再上传。");
  }
  if (width < 200 || height < 200) {
    throw new UploadRejected("VALIDATION_FAILED", "图片尺寸过小，请上传清晰照片。");
  }

  const id = randomUUID();
  const originalKey = `${input.ownerId}/${id}.original`;
  const processedKey = `${input.ownerId}/${id}.webp`;

  const processed = await sharp(input.originalBytes, { limitInputPixels: MAX_PIXELS })
    .rotate()
    .resize({ width: 2000, height: 2000, fit: "inside", withoutEnlargement: true })
    .webp({ quality: 82 })
    .toBuffer();

  const original = await writeObject(originalKey, input.originalBytes);
  await writeObject(processedKey, processed);

  // 重新读取衍生图元数据，确认 EXIF 已被清除。
  const processedMeta = await sharp(processed).metadata();
  if (processedMeta.exif || processedMeta.icc) {
    await removeObject(processedKey);
    await removeObject(originalKey);
    throw new UploadRejected("VALIDATION_FAILED", "图片处理失败，请重试。");
  }

  return {
    objectKey: originalKey,
    processedKey,
    mimeDetected: detected,
    width,
    height,
    sha256: original.sha256,
  };
}

function mimeFromMetadata(format: string | undefined): string | null {
  switch (format) {
    case "jpeg":
      return "image/jpeg";
    case "png":
      return "image/png";
    case "webp":
      return "image/webp";
    default:
      return null;
  }
}

/** 生成缩略图供公开页使用；返回新 key，不改原衍生图。 */
export async function makeThumbnail(processedKey: string, width = 720): Promise<string> {
  const source = readObjectStream(processedKey);
  const chunks: Buffer[] = [];
  for await (const chunk of source) chunks.push(chunk as Buffer);
  const data = Buffer.concat(chunks);
  const resized = await sharp(data).resize({ width, withoutEnlargement: true }).webp({ quality: 76 }).toBuffer();
  const key = processedKey.replace(/\.webp$/, `-${width}.webp`);
  await writeObject(key, resized);
  return key;
}

export { MAX_BYTES, MAX_PIXELS };
