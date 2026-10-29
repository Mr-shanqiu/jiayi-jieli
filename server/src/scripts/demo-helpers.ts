import { encryptPhone, phoneLookupHmac } from "../crypto/keys.ts";
import { query } from "../db/client.ts";

/**
 * 仅用于开发环境演示数据：创建一个已完成成人声明的演示账号。
 * 演示账号走与真实注册相同的加密字段，不存明文手机号；
 * 它没有经过验证码验证，因此只在开发种子脚本里使用，绝不用于生产。
 */
export async function createDraftUserForDemo(phone: string, nickname: string): Promise<string> {
  const existing = await query<{ id: string }>(`SELECT id FROM users WHERE phone_lookup_hmac=$1`, [phoneLookupHmac(phone)]);
  if (existing.rows[0]) return existing.rows[0].id;
  const inserted = await query<{ id: string }>(
    `INSERT INTO users (phone_ciphertext, phone_lookup_hmac, nickname, adult_declared_at)
     VALUES ($1,$2,$3,now()) RETURNING id`,
    [encryptPhone(phone), phoneLookupHmac(phone), nickname],
  );
  return inserted.rows[0]!.id;
}
