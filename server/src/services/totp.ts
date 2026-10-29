import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { SESSION_POLICY } from "../../../shared/protocol.ts";

/**
 * TOTP（RFC 6238）：运营后台第二因素。
 * - 只实现校验所需的最小算法：SHA-1、6 位、30 秒步长、允许前后各 1 步时钟漂移。
 * - 密钥只以密文（crypto/pii.ts）落库；本模块不接触数据库。
 */

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(buffer: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return output;
}

export function base32Decode(input: string): Buffer {
  const normalized = input.toUpperCase().replace(/=+$/g, "").replace(/\s+/g, "");
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of normalized) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index === -1) throw new Error(`非法 Base32 字符：${char}`);
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

/** 生成 160 位随机密钥（Base32 文本，供验证器 App 手动录入）。 */
export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

function hotp(secret: Buffer, counter: number): string {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", secret).update(buffer).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const code =
    ((digest[offset]! & 0x7f) << 24) | (digest[offset + 1]! << 16) | (digest[offset + 2]! << 8) | digest[offset + 3]!;
  return String(code % 1_000_000).padStart(6, "0");
}

export function totpCode(secretBase32: string, at: Date = new Date()): string {
  const counter = Math.floor(at.getTime() / 1000 / SESSION_POLICY.totpStepSeconds);
  return hotp(base32Decode(secretBase32), counter);
}

/**
 * 校验 TOTP：允许 ±1 步漂移；比较使用 timingSafeEqual。
 * 返回 true 只代表“此刻码正确”，是否锁定、重试次数由调用方控制。
 */
export function verifyTotp(secretBase32: string, code: string, at: Date = new Date()): boolean {
  const normalized = code.trim();
  if (!/^\d{6}$/.test(normalized)) return false;
  const secret = base32Decode(secretBase32);
  const counter = Math.floor(at.getTime() / 1000 / SESSION_POLICY.totpStepSeconds);
  const supplied = Buffer.from(normalized);
  for (const drift of [-1, 0, 1]) {
    const expected = Buffer.from(hotp(secret, counter + drift));
    if (supplied.length === expected.length && timingSafeEqual(supplied, expected)) return true;
  }
  return false;
}

/** 生成恢复码（一次性）：8 位人读格式，显示一次、服务端只存摘要。 */
export function generateRecoveryCodes(count = 10): string[] {
  const codes: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const raw = base32Encode(randomBytes(8)).slice(0, 8);
    codes.push(`${raw.slice(0, 4)}-${raw.slice(4)}`);
  }
  return codes;
}

/** otpauth:// 链接：可直接生成二维码，也可让员工手动录入密钥。 */
export function otpauthUrl(secretBase32: string, accountLabel: string): string {
  const label = encodeURIComponent(`嫁衣接力:${accountLabel}`);
  return `otpauth://totp/${label}?secret=${secretBase32}&issuer=${encodeURIComponent("嫁衣接力")}&digits=6&period=30`;
}
