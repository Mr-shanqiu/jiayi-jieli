import { z } from "zod";
import { query } from "../db/client.ts";
import { AppError } from "../http/errors.ts";
import { encryptAddress, decryptAddress } from "../crypto/pii.ts";
import { addressInputSchema, addressPatchSchema } from "../../../shared/schemas.ts";
import { DEFAULT_POLICY } from "../../../shared/protocol.ts";
import { writeAudit } from "./audit.ts";

/**
 * 地址：收件人、电话与详细地址加密存储；一个用户一个默认地址。
 * 列表返回解密后的完整地址仅给本人；运营访问需审计（后续 T-13）。
 */

export interface AddressView {
  id: string;
  recipient: string;
  phoneMasked: string;
  provinceCode: string;
  cityCode: string;
  districtCode: string;
  detail: string;
  isDefault: boolean;
  version: number;
  createdAt: string;
}

type AddressRow = {
  id: string;
  user_id: string;
  recipient_ciphertext: string;
  phone_ciphertext: string;
  province_code: string;
  city_code: string;
  district_code: string;
  detail_ciphertext: string;
  is_default: boolean;
  version: string | number;
  created_at: Date;
};

function mask(phone: string): string {
  return `${phone.slice(0, 3)}****${phone.slice(-4)}`;
}

function toView(row: AddressRow, masked: boolean): AddressView {
  const recipient = decryptAddress(row.recipient_ciphertext);
  const phone = decryptAddress(row.phone_ciphertext);
  const detail = decryptAddress(row.detail_ciphertext);
  return {
    id: row.id,
    recipient,
    phoneMasked: mask(phone),
    provinceCode: row.province_code,
    cityCode: row.city_code,
    districtCode: row.district_code,
    detail: masked ? detail : detail,
    isDefault: row.is_default,
    version: Number(row.version),
    createdAt: new Date(row.created_at).toISOString(),
  };
}

export async function listAddresses(userId: string): Promise<AddressView[]> {
  const result = await query<AddressRow>(
    `SELECT * FROM addresses WHERE user_id=$1 AND deleted_at IS NULL ORDER BY is_default DESC, created_at DESC`,
    [userId],
  );
  await writeAudit({
    actorId: userId,
    actorType: "USER",
    action: "ADDRESS_LIST",
    resourceType: "address",
    sensitiveAccess: true,
  });
  return result.rows.map((row) => toView(row, false));
}

export async function createAddress(
  userId: string,
  input: z.infer<typeof addressInputSchema>,
  requestId?: string,
): Promise<AddressView> {
  const data = addressInputSchema.parse(input);
  const count = await query<{ count: string }>(
    `SELECT count(*) FROM addresses WHERE user_id=$1 AND deleted_at IS NULL`,
    [userId],
  );
  if (Number(count.rows[0]?.count ?? 0) >= DEFAULT_POLICY.maxAddressesPerUser) {
    throw new AppError("VALIDATION_FAILED", { message: "最多保存 10 个地址，请先删除不用的地址。" });
  }
  const existing = await query<{ count: string }>(
    `SELECT count(*) FROM addresses WHERE user_id=$1 AND deleted_at IS NULL`,
    [userId],
  );
  const isDefault = data.isDefault || Number(existing.rows[0]?.count ?? 0) === 0;

  if (isDefault) {
    await query(`UPDATE addresses SET is_default=false WHERE user_id=$1 AND deleted_at IS NULL`, [userId]);
  }
  const result = await query<AddressRow>(
    `INSERT INTO addresses
      (user_id, recipient_ciphertext, phone_ciphertext, province_code, city_code, district_code, detail_ciphertext, is_default)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    [
      userId,
      encryptAddress(data.recipient),
      encryptAddress(data.phone),
      data.provinceCode,
      data.cityCode,
      data.districtCode,
      encryptAddress(data.detail),
      isDefault,
    ],
  );
  await writeAudit({
    actorId: userId,
    actorType: "USER",
    action: "ADDRESS_CREATED",
    resourceType: "address",
    resourceId: result.rows[0]!.id,
    requestId,
    sensitiveAccess: true,
  });
  return toView(result.rows[0]!, false);
}

export async function updateAddress(
  userId: string,
  addressId: string,
  input: z.infer<typeof addressPatchSchema>,
  requestId?: string,
): Promise<AddressView> {
  const data = addressPatchSchema.parse(input);
  const current = await query<AddressRow>(
    `SELECT * FROM addresses WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL`,
    [addressId, userId],
  );
  const row = current.rows[0];
  if (!row) throw new AppError("RESOURCE_NOT_FOUND");
  if (Number(row.version) !== data.expectedVersion) throw new AppError("VERSION_CONFLICT");

  if (data.isDefault) {
    await query(`UPDATE addresses SET is_default=false WHERE user_id=$1 AND deleted_at IS NULL`, [userId]);
  }
  const updated = await query<AddressRow>(
    `UPDATE addresses SET
       recipient_ciphertext=COALESCE($3, recipient_ciphertext),
       phone_ciphertext=COALESCE($4, phone_ciphertext),
       province_code=COALESCE($5, province_code),
       city_code=COALESCE($6, city_code),
       district_code=COALESCE($7, district_code),
       detail_ciphertext=COALESCE($8, detail_ciphertext),
       is_default=COALESCE($9, is_default),
       version=version+1,
       updated_at=now()
     WHERE id=$1 AND user_id=$2 AND version=$10
     RETURNING *`,
    [
      addressId,
      userId,
      data.recipient ? encryptAddress(data.recipient) : null,
      data.phone ? encryptAddress(data.phone) : null,
      data.provinceCode ?? null,
      data.cityCode ?? null,
      data.districtCode ?? null,
      data.detail ? encryptAddress(data.detail) : null,
      typeof data.isDefault === "boolean" ? data.isDefault : null,
      data.expectedVersion,
    ],
  );
  if (!updated.rowCount) throw new AppError("VERSION_CONFLICT");
  await writeAudit({
    actorId: userId,
    actorType: "USER",
    action: "ADDRESS_UPDATED",
    resourceType: "address",
    resourceId: addressId,
    requestId,
    sensitiveAccess: true,
  });
  return toView(updated.rows[0]!, false);
}

export async function deleteAddress(userId: string, addressId: string, requestId?: string): Promise<void> {
  const result = await query(
    `UPDATE addresses SET deleted_at=now(), is_default=false WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL`,
    [addressId, userId],
  );
  if (!result.rowCount) throw new AppError("RESOURCE_NOT_FOUND");
  await writeAudit({
    actorId: userId,
    actorType: "USER",
    action: "ADDRESS_DELETED",
    resourceType: "address",
    resourceId: addressId,
    requestId,
    sensitiveAccess: true,
  });
}

/** 内部使用：订单需要完整地址时单独授权读取，并在调用方写审计。 */
export async function getAddressForOrder(addressId: string, userId: string): Promise<AddressView> {
  const result = await query<AddressRow>(
    `SELECT * FROM addresses WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL`,
    [addressId, userId],
  );
  const row = result.rows[0];
  if (!row) throw new AppError("RESOURCE_NOT_FOUND");
  return toView(row, false);
}
