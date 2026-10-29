import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { getConfig } from "../config.ts";

/**
 * 通用 PII 字段加密（收件人、地址、电话等）。
 * 与手机号查找一样使用 HKDF 派生的专用密钥，密文带版本标记以支持轮换。
 */

function material(): Buffer {
  const value = getConfig().PHONE_ENCRYPTION_KEY;
  const decoded = /^[A-Za-z0-9+/=]+$/.test(value) ? Buffer.from(value, "base64") : Buffer.alloc(0);
  return decoded.length >= 32 ? decoded : Buffer.from(value, "utf8");
}

function keyFor(info: string): Buffer {
  return Buffer.from(hkdfSync("sha256", material(), Buffer.from("jiayi-jieli"), Buffer.from(info), 32));
}

export function encryptAddress(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyFor("address-encryption"), iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return `a1.${iv.toString("base64url")}.${data.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}`;
}

export function decryptAddress(payload: string): string {
  const [version, iv, data, tag] = payload.split(".");
  if (version !== "a1" || !iv || !data || !tag) throw new Error("地址密文格式不正确");
  const decipher = createDecipheriv("aes-256-gcm", keyFor("address-encryption"), Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8");
}

export function addressDigest(plain: string): string {
  return createHmac("sha256", keyFor("address-digest")).update(plain).digest("hex");
}

/** 复核提案等业务载荷加密（与地址同一套 AES-GCM，独立密钥域）。 */
export function encryptPayload(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyFor("payload-encryption"), iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return `p1.${iv.toString("base64url")}.${data.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}`;
}

export function decryptPayload(payload: string): string {
  const [version, iv, data, tag] = payload.split(".");
  if (version !== "p1" || !iv || !data || !tag) throw new Error("业务载荷密文格式不正确");
  const decipher = createDecipheriv("aes-256-gcm", keyFor("payload-encryption"), Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8");
}

/** TOTP 密钥加密保存（数据库泄露不等于验证器失守）。 */
export function encryptTotpSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyFor("totp-encryption"), iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return `t1.${iv.toString("base64url")}.${data.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}`;
}

export function decryptTotpSecret(payload: string): string {
  const [version, iv, data, tag] = payload.split(".");
  if (version !== "t1" || !iv || !data || !tag) throw new Error("TOTP 密钥密文格式不正确");
  const decipher = createDecipheriv("aes-256-gcm", keyFor("totp-encryption"), Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8");
}

/** 恢复码只存摘要；比对时必须用同一密钥域重算。 */
export function recoveryCodeDigest(code: string): string {
  return createHmac("sha256", keyFor("totp-recovery")).update(code.toUpperCase()).digest("hex");
}

/**
 * 实名信息（出借人）：姓名与证件号加密保存，另存不可逆摘要用于查重。
 * 只保存核验结果与摘要，不在日志、通知、审计里出现明文。
 */
export function encryptIdentity(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyFor("identity-encryption"), iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return `i1.${iv.toString("base64url")}.${data.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}`;
}

export function decryptIdentity(payload: string): string {
  const [version, iv, data, tag] = payload.split(".");
  if (version !== "i1" || !iv || !data || !tag) throw new Error("实名密文格式不正确");
  const decipher = createDecipheriv("aes-256-gcm", keyFor("identity-encryption"), Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8");
}

/** 证件号摘要：同一证件号不能登记到两个账号（防一证多号）。 */
export function identityDigest(plain: string): string {
  return createHmac("sha256", keyFor("identity-digest")).update(plain).digest("hex");
}
