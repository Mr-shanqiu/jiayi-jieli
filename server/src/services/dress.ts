import type { PoolClient } from "pg";
import { query, withTransaction } from "../db/client.ts";
import { AppError } from "../http/errors.ts";
import { assertAssetsReadyOwned } from "./assets.ts";
import { validateForSubmit, type DressDraft } from "../domain/dress.ts";
import { writeAudit, enqueueOutbox } from "./audit.ts";
import { assertNotSelf } from "../http/middleware/auth.ts";

/**
 * 礼服发布：版本化草稿 → 送审 → 审核。
 * - 已提交/已审版本不可原地改；编辑会派生新草稿。
 * - 审核通过不自动精选；旧公开版本在修改期间继续展示。
 */

export interface RevisionRow {
  id: string;
  dress_id: string;
  revision_no: number;
  review_state: string;
  title: string | null;
  category: string | null;
  city_code: string | null;
  story: string | null;
  size_labels: string[];
  measurements_json: Record<string, unknown>;
  condition_json: Record<string, unknown>;
  accessories_json: unknown[];
  cleaning_cap_fen: string | null;
  deposit_fen: string | null;
  agreed_value_fen: string | null;
  cleaning_instructions: string | null;
  delivery_methods: string[];
  photo_asset_ids: string[];
  owner_declarations: Record<string, unknown>;
  submitted_at: Date | null;
  review_reason: string | null;
  reviewer_id: string | null;
  reviewed_at: Date | null;
  version: string;
}

const REVISION_COLUMNS = `
  id, dress_id, revision_no, review_state, title, category, city_code, story, size_labels,
  measurements_json, condition_json, accessories_json, cleaning_cap_fen, deposit_fen,
  agreed_value_fen, cleaning_instructions, delivery_methods, photo_asset_ids,
  owner_declarations, submitted_at, review_reason, reviewer_id, reviewed_at, version
`;

export function toRevisionView(row: RevisionRow) {
  return {
    id: row.id,
    dressId: row.dress_id,
    revisionNo: row.revision_no,
    reviewState: row.review_state,
    title: row.title,
    category: row.category,
    cityCode: row.city_code,
    story: row.story,
    sizeLabels: row.size_labels,
    measurements: row.measurements_json,
    condition: row.condition_json,
    accessories: row.accessories_json,
    cleaningCapFen: row.cleaning_cap_fen === null ? null : Number(row.cleaning_cap_fen),
    depositFen: row.deposit_fen === null ? null : Number(row.deposit_fen),
    agreedValueFen: row.agreed_value_fen === null ? null : Number(row.agreed_value_fen),
    cleaningInstructions: row.cleaning_instructions,
    deliveryMethods: row.delivery_methods,
    photoAssetIds: row.photo_asset_ids,
    ownerDeclarations: row.owner_declarations,
    submittedAt: row.submitted_at ? new Date(row.submitted_at).toISOString() : null,
    reviewReason: row.review_reason,
    reviewedAt: row.reviewed_at ? new Date(row.reviewed_at).toISOString() : null,
    version: Number(row.version),
  };
}

export async function createDress(ownerId: string, title?: string) {
  return withTransaction(async (client) => {
    const dress = await client.query<{ id: string; version: string }>(
      `INSERT INTO dresses (owner_id) VALUES ($1) RETURNING id, version`,
      [ownerId],
    );
    const dressId = dress.rows[0]!.id;
    const revision = await client.query<RevisionRow>(
      `INSERT INTO dress_revisions (dress_id, revision_no, title) VALUES ($1,1,$2) RETURNING ${REVISION_COLUMNS}`,
      [dressId, title?.trim() || null],
    );
    await client.query(`UPDATE dresses SET draft_revision_id=$2 WHERE id=$1`, [dressId, revision.rows[0]!.id]);
    await writeAudit(
      { actorId: ownerId, actorType: "USER", action: "DRESS_CREATED", resourceType: "dress", resourceId: dressId },
      client,
    );
    return { dressId, revision: toRevisionView(revision.rows[0]!), version: Number(dress.rows[0]!.version) };
  });
}

export async function getDraft(dressId: string, ownerId: string) {
  const dress = await query<{ id: string; owner_id: string; draft_revision_id: string | null; version: string }>(
    `SELECT id, owner_id, draft_revision_id, version FROM dresses WHERE id=$1`,
    [dressId],
  );
  const row = dress.rows[0];
  if (!row || row.owner_id !== ownerId) throw new AppError("RESOURCE_NOT_FOUND");
  // 被退回后再保存会派生新草稿（旧版本留档），新草稿本身没有退回原因；
  // 这里带上最近一次退回原因，页面才能在改稿过程中一直提示「上一版为什么被退」。
  const lastReject = await query<{ review_reason: string | null }>(
    `SELECT review_reason FROM dress_revisions
      WHERE dress_id=$1 AND review_state='REJECTED'
      ORDER BY revision_no DESC LIMIT 1`,
    [dressId],
  );
  const lastRejectReason = lastReject.rows[0]?.review_reason ?? null;
  if (!row.draft_revision_id) return { draft: null, version: Number(row.version), lastRejectReason };
  const revision = await query<RevisionRow>(`SELECT ${REVISION_COLUMNS} FROM dress_revisions WHERE id=$1`, [
    row.draft_revision_id,
  ]);
  const draft = revision.rows[0] ? toRevisionView(revision.rows[0]) : null;
  return {
    draft,
    version: Number(row.version),
    // 只有草稿还能改（DRAFT/REJECTED）时才提示退回原因；已重新送审就不该再说「上一版被退回」。
    lastRejectReason: draft && (draft.reviewState === "DRAFT" || draft.reviewState === "REJECTED") ? lastRejectReason : null,
  };
}

export async function patchDraft(input: {
  dressId: string;
  ownerId: string;
  expectedVersion: number;
  fields: DressDraft;
  requestId?: string;
}) {
  const fields = input.fields;
  return withTransaction(async (client) => {
    const dress = await client.query<{
      id: string;
      owner_id: string;
      draft_revision_id: string | null;
      approved_revision_id: string | null;
      version: string;
    }>(`SELECT id, owner_id, draft_revision_id, approved_revision_id, version FROM dresses WHERE id=$1 FOR UPDATE`, [
      input.dressId,
    ]);
    const row = dress.rows[0];
    if (!row || row.owner_id !== input.ownerId) throw new AppError("RESOURCE_NOT_FOUND");
    if (Number(row.version) !== input.expectedVersion) throw new AppError("VERSION_CONFLICT");

    let draftId = row.draft_revision_id;
    if (draftId) {
      // 被退回的版本不原地改：派生新草稿，保留原审核记录（AC-023）。
      const state = await client.query<{ review_state: string }>(
        `SELECT review_state FROM dress_revisions WHERE id=$1`,
        [draftId],
      );
      if (state.rows[0]?.review_state === "REJECTED") draftId = null;
    }
    if (!draftId) {
      // 从当前已审/被退回版本派生新草稿，避免直接改历史版本。
      const next = await client.query<{ no: number }>(
        `SELECT COALESCE(max(revision_no),0)+1 AS no FROM dress_revisions WHERE dress_id=$1`,
        [input.dressId],
      );
      const derived = await client.query<RevisionRow>(
        `INSERT INTO dress_revisions
          (dress_id, revision_no, title, category, city_code, story, size_labels, measurements_json,
           condition_json, accessories_json, cleaning_cap_fen, deposit_fen, agreed_value_fen,
           cleaning_instructions, delivery_methods, photo_asset_ids)
         SELECT $1::uuid, $2::int, title, category, city_code, story, size_labels, measurements_json,
           condition_json, accessories_json, cleaning_cap_fen, deposit_fen, agreed_value_fen,
           cleaning_instructions, delivery_methods, photo_asset_ids
         FROM dress_revisions WHERE id = COALESCE($3::uuid, $4::uuid)
         RETURNING ${REVISION_COLUMNS}`,
        [input.dressId, next.rows[0]!.no, row.approved_revision_id, row.draft_revision_id],
      );
      draftId = derived.rows[0]!.id;
    }

    if (fields.photoAssetIds) {
      await assertAssetsReadyOwned(client, fields.photoAssetIds, input.ownerId);
    }
    const defAssetIds = (fields.condition?.defectAssetIds ?? []) as string[];
    if (defAssetIds.length > 0) await assertAssetsReadyOwned(client, defAssetIds, input.ownerId);

    const updated = await client.query<RevisionRow>(
      `UPDATE dress_revisions SET
        title = COALESCE($2, title),
        category = COALESCE($3, category),
        city_code = COALESCE($4, city_code),
        story = COALESCE($5, story),
        size_labels = COALESCE($6, size_labels),
        measurements_json = COALESCE($7, measurements_json),
        condition_json = COALESCE($8, condition_json),
        accessories_json = COALESCE($9, accessories_json),
        cleaning_cap_fen = COALESCE($10, cleaning_cap_fen),
        deposit_fen = COALESCE($11, deposit_fen),
        agreed_value_fen = COALESCE($12, agreed_value_fen),
        cleaning_instructions = COALESCE($13, cleaning_instructions),
        delivery_methods = COALESCE($14, delivery_methods),
        photo_asset_ids = COALESCE($15, photo_asset_ids),
        owner_declarations = COALESCE($16, owner_declarations),
        version = version + 1,
        updated_at = now()
       WHERE id=$1 AND review_state IN ('DRAFT','REJECTED')
       RETURNING ${REVISION_COLUMNS}`,
      [
        draftId,
        fields.title ?? null,
        fields.category ?? null,
        fields.cityCode ?? null,
        fields.story ?? null,
        fields.sizeLabels ?? null,
        fields.measurements ? JSON.stringify(fields.measurements) : null,
        fields.condition ? JSON.stringify(fields.condition) : null,
        fields.accessories ? JSON.stringify(fields.accessories) : null,
        fields.cleaningCapFen ?? null,
        fields.depositFen ?? null,
        fields.agreedValueFen ?? null,
        fields.cleaningInstructions ?? null,
        fields.deliveryMethods ?? null,
        fields.photoAssetIds ?? null,
        fields.ownerDeclarations ? JSON.stringify(fields.ownerDeclarations) : null,
      ],
    );
    if (!updated.rowCount) throw new AppError("REVISION_CHANGED", { message: "当前不是可编辑的草稿，请刷新页面。" });

    await client.query(`UPDATE dresses SET draft_revision_id=$2, version=version+1, updated_at=now() WHERE id=$1`, [
      input.dressId,
      draftId,
    ]);
    await writeAudit(
      {
        actorId: input.ownerId,
        actorType: "USER",
        action: "DRESS_DRAFT_UPDATED",
        resourceType: "dress",
        resourceId: input.dressId,
        requestId: input.requestId,
      },
      client,
    );
    const fresh = await client.query<{ version: string }>(`SELECT version FROM dresses WHERE id=$1`, [input.dressId]);
    return { draft: toRevisionView(updated.rows[0]!), version: Number(fresh.rows[0]!.version) };
  });
}

export async function submitDraft(input: {
  dressId: string;
  ownerId: string;
  expectedVersion: number;
  declarations: Record<string, boolean>;
  policyVersion: string;
  requestId?: string;
}) {
  return withTransaction(async (client) => {
    const dress = await client.query<{
      id: string;
      owner_id: string;
      draft_revision_id: string | null;
      version: string;
      archived_at: Date | null;
    }>(`SELECT id, owner_id, draft_revision_id, version, archived_at FROM dresses WHERE id=$1 FOR UPDATE`, [
      input.dressId,
    ]);
    const row = dress.rows[0];
    if (!row || row.owner_id !== input.ownerId) throw new AppError("RESOURCE_NOT_FOUND");
    if (row.archived_at) throw new AppError("ORDER_STATE_CONFLICT", { message: "已归档的礼服不能送审。" });
    if (Number(row.version) !== input.expectedVersion) throw new AppError("VERSION_CONFLICT");
    if (!row.draft_revision_id) throw new AppError("VALIDATION_FAILED", { message: "没有可提交的草稿。" });

    const revision = await client.query<RevisionRow>(
      `SELECT ${REVISION_COLUMNS} FROM dress_revisions WHERE id=$1 FOR UPDATE`,
      [row.draft_revision_id],
    );
    const draft = revision.rows[0]!;
    if (draft.review_state !== "DRAFT" && draft.review_state !== "REJECTED") {
      throw new AppError("ORDER_STATE_CONFLICT", { message: "该版本已提交，请勿重复送审。" });
    }
    const errors = validateForSubmit({
      title: draft.title,
      category: draft.category,
      cityCode: draft.city_code,
      story: draft.story,
      sizeLabels: draft.size_labels,
      measurements: draft.measurements_json,
      condition: draft.condition_json,
      accessories: draft.accessories_json,
      cleaningCapFen: draft.cleaning_cap_fen === null ? null : Number(draft.cleaning_cap_fen),
      depositFen: draft.deposit_fen === null ? null : Number(draft.deposit_fen),
      agreedValueFen: draft.agreed_value_fen === null ? null : Number(draft.agreed_value_fen),
      cleaningInstructions: draft.cleaning_instructions,
      deliveryMethods: draft.delivery_methods,
      photoAssetIds: draft.photo_asset_ids,
    });
    if (Object.keys(errors).length > 0) {
      throw new AppError("VALIDATION_FAILED", { message: "还有未填写完整的项目。", fieldErrors: errors });
    }
    await assertAssetsReadyOwned(client, draft.photo_asset_ids, input.ownerId);

    await client.query(
      `UPDATE dress_revisions
       SET review_state='PENDING', submitted_at=now(), owner_declarations=$2,
           review_reason=NULL, reviewer_id=NULL, reviewed_at=NULL, version=version+1
       WHERE id=$1`,
      [draft.id, JSON.stringify(input.declarations)],
    );
    await client.query(`UPDATE dresses SET version=version+1, updated_at=now() WHERE id=$1`, [input.dressId]);
    await writeAudit(
      {
        actorId: input.ownerId,
        actorType: "USER",
        action: "DRESS_SUBMITTED",
        resourceType: "dress_revision",
        resourceId: draft.id,
        requestId: input.requestId,
      },
      client,
    );
    await enqueueOutbox(client, {
      eventKey: `dress-submitted:${draft.id}`,
      eventType: "DRESS_SUBMITTED",
      payload: { dressId: input.dressId, revisionId: draft.id },
    });
    const fresh = await client.query<{ version: string }>(`SELECT version FROM dresses WHERE id=$1`, [input.dressId]);
    return { reviewState: "PENDING", version: Number(fresh.rows[0]!.version) };
  });
}

/** 所有者暂停/恢复新申请，不影响已有订单。 */
export async function setPublication(input: {
  dressId: string;
  ownerId: string;
  expectedVersion: number;
  acceptingRequests: boolean;
  requestId?: string;
}) {
  return withTransaction(async (client) => {
    const dress = await client.query<{
      owner_id: string;
      version: string;
      approved_revision_id: string | null;
      physical_state: string;
      archived_at: Date | null;
    }>(`SELECT owner_id, version, approved_revision_id, physical_state, archived_at FROM dresses WHERE id=$1 FOR UPDATE`, [
      input.dressId,
    ]);
    const row = dress.rows[0];
    if (!row || row.owner_id !== input.ownerId) throw new AppError("RESOURCE_NOT_FOUND");
    if (Number(row.version) !== input.expectedVersion) throw new AppError("VERSION_CONFLICT");
    if (input.acceptingRequests) {
      if (!row.approved_revision_id) throw new AppError("ORDER_STATE_CONFLICT", { message: "礼服尚未审核通过，不能开放申请。" });
      if (row.archived_at) throw new AppError("ORDER_STATE_CONFLICT", { message: "已归档的礼服不能恢复发布。" });
      if (row.physical_state !== "READY") {
        throw new AppError("ORDER_STATE_CONFLICT", { message: "礼服当前不在可出借状态，请先处理归还或清洗。" });
      }
    }
    await client.query(
      `UPDATE dresses SET accepting_requests=$2, version=version+1, updated_at=now() WHERE id=$1`,
      [input.dressId, input.acceptingRequests],
    );
    await writeAudit(
      {
        actorId: input.ownerId,
        actorType: "USER",
        action: input.acceptingRequests ? "DRESS_PUBLISHED" : "DRESS_PAUSED",
        resourceType: "dress",
        resourceId: input.dressId,
        requestId: input.requestId,
      },
      client,
    );
    return { acceptingRequests: input.acceptingRequests, version: input.expectedVersion + 1 };
  });
}

export async function archiveDress(input: {
  dressId: string;
  ownerId: string;
  expectedVersion: number;
  reason: string;
  requestId?: string;
}) {
  return withTransaction(async (client) => {
    const dress = await client.query<{ owner_id: string; version: string; archived_at: Date | null }>(
      `SELECT owner_id, version, archived_at FROM dresses WHERE id=$1 FOR UPDATE`,
      [input.dressId],
    );
    const row = dress.rows[0];
    if (!row || row.owner_id !== input.ownerId) throw new AppError("RESOURCE_NOT_FOUND");
    if (Number(row.version) !== input.expectedVersion) throw new AppError("VERSION_CONFLICT");
    if (row.archived_at) throw new AppError("ORDER_STATE_CONFLICT", { message: "礼服已归档。" });
    const active = await client.query(
      `SELECT 1 FROM orders WHERE dress_id=$1 AND state IN ('REQUESTED','AWAITING_PAYMENT','CONFIRMED','OUTBOUND','IN_USE','RETURNING','INSPECTING','CLEANING') LIMIT 1`,
      [input.dressId],
    );
    if (active.rowCount) {
      throw new AppError("ORDER_STATE_CONFLICT", { message: "存在进行中的订单，暂不能归档。可先暂停新申请。" });
    }
    await client.query(
      `UPDATE dresses SET archived_at=now(), accepting_requests=false, version=version+1, updated_at=now() WHERE id=$1`,
      [input.dressId],
    );
    await writeAudit(
      {
        actorId: input.ownerId,
        actorType: "USER",
        action: "DRESS_ARCHIVED",
        resourceType: "dress",
        resourceId: input.dressId,
        reason: input.reason,
        requestId: input.requestId,
      },
      client,
    );
    return { archived: true };
  });
}

export async function deleteDraftDress(dressId: string, ownerId: string): Promise<void> {
  await withTransaction(async (client) => {
    const dress = await client.query<{ owner_id: string; approved_revision_id: string | null }>(
      `SELECT owner_id, approved_revision_id FROM dresses WHERE id=$1 FOR UPDATE`,
      [dressId],
    );
    const row = dress.rows[0];
    if (!row || row.owner_id !== ownerId) throw new AppError("RESOURCE_NOT_FOUND");
    if (row.approved_revision_id) throw new AppError("ORDER_STATE_CONFLICT", { message: "已发布过的礼服不能删除，请使用归档。" });
    const orders = await client.query(`SELECT 1 FROM orders WHERE dress_id=$1 LIMIT 1`, [dressId]);
    if (orders.rowCount) throw new AppError("ORDER_STATE_CONFLICT", { message: "礼服已有订单记录，不能删除。" });
    await client.query(`DELETE FROM dresses WHERE id=$1`, [dressId]);
  });
}

/* ------------------------------ 审核 ------------------------------ */

export async function listPendingRevisions(reviewerId: string) {
  const rows = await query<RevisionRow & { owner_nickname: string }>(
    `SELECT ${REVISION_COLUMNS.split(",").map((c) => `dr.${c.trim()}`).join(", ")}, u.nickname AS owner_nickname
     FROM dress_revisions dr
     JOIN users u ON u.id = (SELECT owner_id FROM dresses WHERE id = dr.dress_id)
     WHERE dr.review_state='PENDING'
     ORDER BY dr.submitted_at ASC LIMIT 50`,
  );
  void reviewerId;
  return rows.rows.map((row) => ({ ...toRevisionView(row), ownerNickname: row.owner_nickname }));
}

export async function reviewRevision(input: {
  revisionId: string;
  reviewerId: string;
  decision: "APPROVE" | "REJECT";
  reason?: string;
  reasonCodes?: string[];
  requestId?: string;
}) {
  return withTransaction(async (client) => {
    const result = await client.query<RevisionRow & { owner_id: string; dress_id: string }>(
      `SELECT ${REVISION_COLUMNS.split(",").map((c) => `dr.${c.trim()}`).join(", ")}, d.owner_id, dr.dress_id
       FROM dress_revisions dr JOIN dresses d ON d.id = dr.dress_id
       WHERE dr.id=$1 FOR UPDATE OF dr, d`,
      [input.revisionId],
    );
    const row = result.rows[0];
    if (!row) throw new AppError("RESOURCE_NOT_FOUND");
    assertNotSelf(input.reviewerId, row.owner_id);
    if (row.review_state !== "PENDING") throw new AppError("ORDER_STATE_CONFLICT", { message: "该版本不在待审状态。" });
    if (input.decision === "REJECT" && (!input.reason || input.reason.trim().length < 2)) {
      throw new AppError("VALIDATION_FAILED", { fieldErrors: { reason: "退回需要填写原因。" } });
    }
    const nextState = input.decision === "APPROVE" ? "APPROVED" : "REJECTED";
    await client.query(
      `UPDATE dress_revisions SET review_state=$2, reviewer_id=$3, reviewed_at=now(),
        review_reason=$4, version=version+1 WHERE id=$1`,
      [row.id, nextState, input.reviewerId, input.reason?.trim() || null],
    );
    if (input.decision === "APPROVE") {
      await client.query(
        `UPDATE dresses SET approved_revision_id=$2, draft_revision_id=NULL, version=version+1, updated_at=now() WHERE id=$1`,
        [row.dress_id, row.id],
      );
      // 公开图转为可公开衍生图（原图仍私有）。
      await client.query(
        `UPDATE assets SET visibility='PUBLIC_DERIVATIVE', updated_at=now() WHERE id = ANY($1::uuid[])`,
        [row.photo_asset_ids],
      );
    } else {
      // 退回后保留为可编辑草稿，方便所有者修改后重新送审。
      await client.query(`UPDATE dress_revisions SET review_state='REJECTED' WHERE id=$1`, [row.id]);
      await client.query(
        `UPDATE dresses SET draft_revision_id=$2, version=version+1, updated_at=now() WHERE id=$1`,
        [row.dress_id, row.id],
      );
    }
    await writeAudit(
      {
        actorId: input.reviewerId,
        actorType: "STAFF",
        action: input.decision === "APPROVE" ? "DRESS_REVISION_APPROVED" : "DRESS_REVISION_REJECTED",
        resourceType: "dress_revision",
        resourceId: row.id,
        reason: input.reason,
        requestId: input.requestId,
      },
      client,
    );
    const owner = await client.query<{ event_key: string }>(
      `INSERT INTO notifications (user_id, event_key, type, title, safe_body, target_path)
       VALUES ($1,$2,'SYSTEM',$3,$4,'/me/lending')
       ON CONFLICT (user_id, event_key) DO NOTHING
       RETURNING event_key`,
      [
        row.owner_id,
        `dress-review:${row.id}:${nextState}`,
        input.decision === "APPROVE" ? "礼服审核通过" : "礼服审核被退回",
        input.decision === "APPROVE"
          ? "你可以决定是否开放申请；页面不会自动上精选。"
          : (input.reason ?? "请按提示修改后重新提交。"),
      ],
    );
    if (owner.rowCount) {
      await enqueueOutbox(client, {
        eventKey: `notice:dress-review:${row.id}:${nextState}`,
        eventType: "NOTIFICATION_CREATED",
        payload: { userId: row.owner_id },
      });
    }
    return { reviewState: nextState };
  });
}

/* ------------------------------ 查询 ------------------------------ */

export async function listOwnDresses(ownerId: string) {
  const rows = await query<{
    id: string;
    version: string;
    accepting_requests: boolean;
    physical_state: string;
    archived_at: Date | null;
    approved_revision_id: string | null;
    draft_revision_id: string | null;
    created_at: Date;
    title: string | null;
    draft_state: string | null;
    draft_reason: string | null;
    next_available: string | null;
    pending_requests: string;
  }>(
    `SELECT d.id, d.version, d.accepting_requests, d.physical_state, d.archived_at,
            d.approved_revision_id, d.draft_revision_id, d.created_at,
            COALESCE(ar.title, dr.title) AS title,
            dr.review_state AS draft_state, dr.review_reason AS draft_reason,
            (SELECT min(r.start_date)::text FROM reservations r
              WHERE r.dress_id=d.id AND r.state IN ('HOLD','CONFIRMED','ACTIVE') AND r.end_date_exclusive > current_date) AS next_available,
            (SELECT count(*) FROM orders o WHERE o.dress_id=d.id AND o.state='REQUESTED') AS pending_requests
     FROM dresses d
     LEFT JOIN dress_revisions ar ON ar.id = d.approved_revision_id
     LEFT JOIN dress_revisions dr ON dr.id = d.draft_revision_id
     WHERE d.owner_id=$1
     ORDER BY d.created_at DESC`,
    [ownerId],
  );
  return rows.rows.map((row) => ({
    id: row.id,
    title: row.title,
    version: Number(row.version),
    acceptingRequests: row.accepting_requests,
    physicalState: row.physical_state,
    archivedAt: row.archived_at ? new Date(row.archived_at).toISOString() : null,
    approvedRevisionId: row.approved_revision_id,
    draftRevisionId: row.draft_revision_id,
    draftState: row.draft_state,
    draftReason: row.draft_reason,
    nextAvailableDate: row.next_available,
    pendingRequests: Number(row.pending_requests),
    createdAt: new Date(row.created_at).toISOString(),
    published: !!row.approved_revision_id && !row.archived_at,
  }));
}

export async function getRevisionForOwner(dressId: string, ownerId: string, revisionId?: string) {
  const dress = await query<{ owner_id: string; approved_revision_id: string | null; draft_revision_id: string | null }>(
    `SELECT owner_id, approved_revision_id, draft_revision_id FROM dresses WHERE id=$1`,
    [dressId],
  );
  const row = dress.rows[0];
  if (!row || row.owner_id !== ownerId) throw new AppError("RESOURCE_NOT_FOUND");
  const target = revisionId ?? row.draft_revision_id ?? row.approved_revision_id;
  if (!target) throw new AppError("RESOURCE_NOT_FOUND");
  const revision = await query<RevisionRow>(`SELECT ${REVISION_COLUMNS} FROM dress_revisions WHERE id=$1 AND dress_id=$2`, [
    target,
    dressId,
  ]);
  if (!revision.rows[0]) throw new AppError("RESOURCE_NOT_FOUND");
  return toRevisionView(revision.rows[0]);
}

export async function addBlock(input: {
  dressId: string;
  ownerId: string;
  startDate: string;
  endDateExclusive: string;
  reason: string;
  requestId?: string;
}) {
  if (input.endDateExclusive <= input.startDate) {
    throw new AppError("VALIDATION_FAILED", { fieldErrors: { endDateExclusive: "结束日期必须晚于开始日期。" } });
  }
  return withTransaction(async (client) => {
    const dress = await client.query<{ owner_id: string }>(`SELECT owner_id FROM dresses WHERE id=$1 FOR UPDATE`, [
      input.dressId,
    ]);
    if (!dress.rows[0] || dress.rows[0].owner_id !== input.ownerId) throw new AppError("RESOURCE_NOT_FOUND");
    const conflict = await client.query(
      `SELECT 1 FROM reservations
       WHERE dress_id=$1 AND state IN ('HOLD','CONFIRMED','ACTIVE','RELEASE_PENDING')
         AND daterange(start_date, end_date_exclusive, '[)') && daterange($2::date,$3::date,'[)') LIMIT 1`,
      [input.dressId, input.startDate, input.endDateExclusive],
    );
    if (conflict.rowCount) throw new AppError("AVAILABILITY_CONFLICT", { message: "该区间已有订单占用，不能封锁。" });
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO dress_blocks (dress_id, start_date, end_date_exclusive, reason, created_by)
       VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [input.dressId, input.startDate, input.endDateExclusive, input.reason, input.ownerId],
    );
    await writeAudit(
      {
        actorId: input.ownerId,
        actorType: "USER",
        action: "DRESS_BLOCK_ADDED",
        resourceType: "dress",
        resourceId: input.dressId,
        requestId: input.requestId,
      },
      client,
    );
    return { blockId: inserted.rows[0]!.id };
  });
}

export async function listBlocks(dressId: string, ownerId: string) {
  const dress = await query<{ owner_id: string }>(`SELECT owner_id FROM dresses WHERE id=$1`, [dressId]);
  if (!dress.rows[0] || dress.rows[0].owner_id !== ownerId) throw new AppError("RESOURCE_NOT_FOUND");
  const rows = await query<{ id: string; start_date: string; end_date_exclusive: string; reason: string | null }>(
    `SELECT id, start_date::text, end_date_exclusive::text, reason FROM dress_blocks WHERE dress_id=$1 ORDER BY start_date`,
    [dressId],
  );
  return rows.rows.map((row) => ({
    id: row.id,
    // date 列直接取文本：转 Date 会按本地时区解释，早于 UTC 的时区会少一天。
    startDate: row.start_date,
    endDateExclusive: row.end_date_exclusive,
    reason: row.reason,
  }));
}

export async function removeBlock(dressId: string, ownerId: string, blockId: string) {
  const dress = await query<{ owner_id: string }>(`SELECT owner_id FROM dresses WHERE id=$1`, [dressId]);
  if (!dress.rows[0] || dress.rows[0].owner_id !== ownerId) throw new AppError("RESOURCE_NOT_FOUND");
  const result = await query(`DELETE FROM dress_blocks WHERE id=$1 AND dress_id=$2`, [blockId, dressId]);
  if (!result.rowCount) throw new AppError("RESOURCE_NOT_FOUND");
}

export { type PoolClient };
