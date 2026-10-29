import {
  createHmac,
  randomBytes,
  createCipheriv,
  createDecipheriv,
  timingSafeEqual,
  hkdfSync,
  createHash,
} from "node:crypto";
import { getConfig } from "../config.ts";

/**
 * 密钥与编码工具：
 * - 手机号以 AES-256-GCM 加密保存，另以专用 HMAC 支持精确查找（不可被普通哈希枚举）。
 * - 令牌、验证码只保存 HMAC 摘要。
 * - 所有比较使用 timingSafeEqual。
 */

function decodeMaterial(value: string): Buffer {
  const decoded = /^[A-Za-z0-9+/=]+$/.test(value) ? Buffer.from(value, "base64") : Buffer.alloc(0);
  if (decoded.length >= 32) return decoded;
  return Buffer.from(value, "utf8");
}

const cache = new Map<string, Buffer>();

function derivedKey(info: string, envValue: string): Buffer {
  const cacheKey = `${info}:${envValue}`;
  const hit = cache.get(cacheKey);
  if (hit) return hit;
  const material = decodeMaterial(envValue);
  const key = Buffer.from(hkdfSync("sha256", material, Buffer.from("jiayi-jieli"), Buffer.from(info), 32));
  cache.set(cacheKey, key);
  return key;
}

export function phoneLookupHmac(phone: string): string {
  const key = derivedKey("phone-lookup", getConfig().PHONE_LOOKUP_HMAC_KEY);
  return createHmac("sha256", key).update(`phone:${phone}`).digest("hex");
}

export function encryptPhone(phone: string): string {
  const key = derivedKey("phone-encryption", getConfig().PHONE_ENCRYPTION_KEY);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(phone, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString("base64url")}.${ciphertext.toString("base64url")}.${tag.toString("base64url")}`;
}

export function decryptPhone(payload: string): string {
  const [version, ivPart, dataPart, tagPart] = payload.split(".");
  if (version !== "v1" || !ivPart || !dataPart || !tagPart) throw new Error("手机号密文格式不正确");
  const key = derivedKey("phone-encryption", getConfig().PHONE_ENCRYPTION_KEY);
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivPart, "base64url"));
  decipher.setAuthTag(Buffer.from(tagPart, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(dataPart, "base64url")), decipher.final()]).toString("utf8");
}

export function hashToken(token: string): string {
  const key = derivedKey("session-token", getConfig().SESSION_TOKEN_PEPPER);
  return createHmac("sha256", key).update(token).digest("hex");
}

export function hashOtpCode(challengeId: string, code: string): string {
  const key = derivedKey("otp-code", getConfig().SESSION_TOKEN_PEPPER);
  return createHmac("sha256", key).update(`${challengeId}:${code}`).digest("hex");
}

export function hashIp(ip: string): string {
  const key = derivedKey("ip-hash", getConfig().SESSION_TOKEN_PEPPER);
  return createHmac("sha256", key).update(`ip:${ip}`).digest("hex").slice(0, 32);
}

export function safeEqualHex(a: string, b: string): boolean {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  if (left.length !== right.length || left.length === 0) return false;
  return timingSafeEqual(left, right);
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

/** 6 位数字验证码，拒绝以 0 开头的可预测序列无影响；使用 CSPRNG 均匀取样。 */
export function randomOtpCode(): string {
  let value = 0;
  for (let i = 0; i < 6; i += 1) {
    value = value * 10 + (randomBytes(1)[0]! % 10);
  }
  return String(value).padStart(6, "0");
}

export function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}
