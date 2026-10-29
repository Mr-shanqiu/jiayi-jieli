import React, { useMemo, useState } from "react";
import { api } from "../../api/client.js";
import { useAdmin } from "./AdminLayout.jsx";
import {
  Badge,
  DataTable,
  Empty,
  ErrorNote,
  Loading,
  Modal,
  Notice,
  RefreshButton,
  TwoStepButton,
  formatDateTime,
  formatFen,
  useAsync,
} from "./shared.jsx";

const photoUrl = (assetId) => `/api/v1/uploads/${assetId}/file`;

const REJECT_REASON_CODES = ["照片与实物不符", "信息不完整", "权属存疑", "价格异常", "其他"];

/**
 * 礼服审核：待审版本核验（照片、信息、声明）与精选位管理。
 * 审核动作会记录理由；拒绝必须给用户可行动的反馈。
 */
export function AdminReviewsPage() {
  const revisions = useAsync(() => api.adminPendingRevisions(), []);
  const [target, setTarget] = useState(null);
  const [notice, setNotice] = useState(null);

  return (
    <section className="adm-page">
      <header className="adm-page-head">
        <div>
          <h1>礼服审核</h1>
          <p className="muted">待审版本按提交时间排序；精选位只接受已审核通过的礼服。</p>
        </div>
        <RefreshButton onClick={revisions.reload} busy={revisions.loading} />
      </header>

      <ErrorNote error={revisions.error} onRetry={revisions.reload} />
      {revisions.loading && !revisions.data && <Loading />}
      {revisions.data && (revisions.data.data.items.length === 0 ? (
        <Empty>没有待审核的礼服版本。</Empty>
      ) : (
        <DataTable head={["标题", "衣主", "城市", "提交时间", "版本", "操作"]}>
          {revisions.data.data.items.map((item) => (
            <tr key={item.id}>
              <td>{item.title}</td>
              <td>{item.ownerNickname}</td>
              <td className="small">{item.cityCode}</td>
              <td className="small muted">{formatDateTime(item.submittedAt)}</td>
              <td className="small">v{item.revisionNo}</td>
              <td>
                <button type="button" className="adm-btn small" onClick={() => setTarget(item)}>
                  审核
                </button>
              </td>
            </tr>
          ))}
        </DataTable>
      ))}

      {notice && <Notice onClose={() => setNotice(null)}>{notice}</Notice>}
      {target && (
        <ReviewModal
          revision={target}
          onClose={() => setTarget(null)}
          onDone={(message) => {
            setTarget(null);
            setNotice(message);
            revisions.reload();
          }}
        />
      )}

      <FeaturedSection />
      <IdentitySection />
    </section>
  );
}

function ReviewModal({ revision, onClose, onDone }) {
  const [decision, setDecision] = useState("APPROVE");
  const [reason, setReason] = useState("");
  const [reasonCodes, setReasonCodes] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      await api.adminReviewRevision(revision.id, {
        decision,
        reason: reason.trim() || undefined,
        reasonCodes: reasonCodes.length ? reasonCodes : undefined,
      });
      onDone(decision === "APPROVE" ? "已通过，礼服将出现在列表。" : "已驳回，衣主会收到修改意见。");
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={`审核 · ${revision.title}`} subtitle={`衣主 ${revision.ownerNickname ?? ""} · 提交于 ${formatDateTime(revision.submittedAt)}`} onClose={onClose} wide>
      <div className="adm-detail">
        <div className="adm-detail-grid">
          <section>
            <h3>信息</h3>
            <dl className="adm-facts">
              <div>
                <dt>分类 / 城市</dt>
                <dd>
                  {revision.category} · {revision.cityCode}
                </dd>
              </div>
              <div>
                <dt>尺码</dt>
                <dd>{(revision.sizeLabels ?? []).join(" / ") || "—"}</dd>
              </div>
              <div>
                <dt>清洗上限 / 押金</dt>
                <dd>
                  {formatFen(revision.cleaningCapFen)} / {formatFen(revision.depositFen)}
                </dd>
              </div>
              <div>
                <dt>声明</dt>
                <dd className="small">
                  {revision.ownerDeclarations
                    ? Object.entries(revision.ownerDeclarations)
                        .filter(([, value]) => value)
                        .map(([key]) => key)
                        .join("、") || "—"
                    : "—"}
                </dd>
              </div>
            </dl>
            <p className="muted small">{revision.story}</p>
          </section>
          <section>
            <h3>照片（{revision.photoAssetIds?.length ?? 0} 张）</h3>
            <div className="adm-photo-grid">
              {(revision.photoAssetIds ?? []).map((assetId) => (
                <a key={assetId} href={photoUrl(assetId)} target="_blank" rel="noreferrer">
                  <img src={photoUrl(assetId)} alt="礼服照片" loading="lazy" />
                </a>
              ))}
            </div>
          </section>
        </div>
        <div className="adm-form">
          <label>
            结论
            <select className="adm-input" value={decision} onChange={(event) => setDecision(event.target.value)}>
              <option value="APPROVE">通过</option>
              <option value="REJECT">驳回</option>
            </select>
          </label>
          {decision === "REJECT" && (
            <div className="adm-checks">
              {REJECT_REASON_CODES.map((code) => (
                <label key={code} className="adm-check">
                  <input
                    type="checkbox"
                    checked={reasonCodes.includes(code)}
                    onChange={(event) =>
                      setReasonCodes((current) =>
                        event.target.checked ? [...current, code] : current.filter((item) => item !== code),
                      )
                    }
                  />
                  {code}
                </label>
              ))}
            </div>
          )}
          <label>
            备注（可选，会展示给衣主）
            <textarea className="adm-input" rows={2} value={reason} onChange={(event) => setReason(event.target.value)} />
          </label>
          <ErrorNote error={error} />
          <div className="adm-form-actions">
            <TwoStepButton
              label="提交审核"
              confirmLabel="确认提交？"
              disabled={busy || (decision === "REJECT" && reasonCodes.length === 0 && reason.trim().length === 0)}
              onConfirm={submit}
            />
            <button type="button" className="adm-btn ghost" onClick={onClose}>
              取消
            </button>
          </div>
        </div>
      </div>
    </Modal>
  );
}

function FeaturedSection() {
  const featured = useAsync(() => api.adminFeatured(), []);
  const candidates = featured.data?.data.candidates ?? [];
  const [selected, setSelected] = useState(null); // null = 未修改，使用服务端顺序
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);

  const currentIds = useMemo(() => {
    if (selected) return selected;
    return (featured.data?.data.featured ?? []).filter((item) => item.enabled).map((item) => item.dressId);
  }, [selected, featured.data]);

  function toggle(dressId) {
    setSelected((current) => {
      const base = current ?? currentIds;
      return base.includes(dressId) ? base.filter((id) => id !== dressId) : [...base, dressId];
    });
  }

  function move(dressId, delta) {
    setSelected((current) => {
      const base = [...(current ?? currentIds)];
      const index = base.indexOf(dressId);
      const next = index + delta;
      if (index < 0 || next < 0 || next >= base.length) return base;
      [base[index], base[next]] = [base[next], base[index]];
      return base;
    });
  }

  async function save() {
    setBusy(true);
    setError(null);
    try {
      await api.adminUpdateFeatured({ dressIds: currentIds });
      setNotice("精选位已保存（顺序即展示顺序）。");
      setSelected(null);
      featured.reload();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <article className="adm-section">
      <header>
        <h2>首页精选位</h2>
        <span className="adm-count">{currentIds.length} / 20</span>
      </header>
      <ErrorNote error={featured.error} onRetry={featured.reload} />
      {featured.loading && !featured.data && <Loading />}
      {featured.data && (
        <>
          <p className="muted small">勾选即入选；下方列表顺序 = 展示顺序。只会保存“已审核通过、未归档”的礼服。</p>
          <ol className="adm-featured-order">
            {currentIds.map((dressId, index) => {
              const candidate = candidates.find((item) => item.dressId === dressId);
              return (
                <li key={dressId}>
                  <span className="mono small">{index + 1}.</span>
                  {candidate?.title ?? dressId.slice(0, 8)}
                  <span className="adm-row-actions">
                    <button type="button" className="adm-btn small" onClick={() => move(dressId, -1)}>
                      ↑
                    </button>
                    <button type="button" className="adm-btn small" onClick={() => move(dressId, 1)}>
                      ↓
                    </button>
                    <button type="button" className="adm-btn small" onClick={() => toggle(dressId)}>
                      移除
                    </button>
                  </span>
                </li>
              );
            })}
            {currentIds.length === 0 && <Empty>暂无精选，勾选下方候选项加入。</Empty>}
          </ol>
          <h3>候选项</h3>
          <div className="adm-checks">
            {candidates.map((candidate) => (
              <label key={candidate.dressId} className="adm-check">
                <input
                  type="checkbox"
                  checked={currentIds.includes(candidate.dressId)}
                  onChange={() => toggle(candidate.dressId)}
                />
                {candidate.title}
                <Badge>{candidate.cityCode}</Badge>
              </label>
            ))}
            {candidates.length === 0 && <Empty>没有可选礼服（需先有审核通过的礼服）。</Empty>}
          </div>
          <Notice onClose={() => setNotice(null)}>{notice}</Notice>
          <div className="adm-form-actions">
            <TwoStepButton label="保存精选" confirmLabel="确认保存？" disabled={busy || !selected} onConfirm={save} />
          </div>
        </>
      )}
    </article>
  );
}

/**
 * 出借人实名核验：只展示脱敏信息。列表与裁决都只回状态和掩码，
 * 完整证件号不下发到浏览器，审核员据线下材料比对后给结论。
 */
function IdentitySection() {
  const queue = useAsync(() => api.adminLenderIdentities(), []);
  const [target, setTarget] = useState(null);
  const [notice, setNotice] = useState(null);
  const items = queue.data?.data.items ?? [];

  return (
    <article className="adm-section">
      <header>
        <h2>实名待核验</h2>
        <span className="adm-count">{items.length}</span>
      </header>
      <p className="muted small">出借人登记实名后才能发布礼服；这里只显示脱敏信息，裁决后本人会在「个人中心」看到结果。</p>
      <ErrorNote error={queue.error} onRetry={queue.reload} />
      {queue.loading && !queue.data && <Loading />}
      {queue.data && (items.length === 0 ? (
        <Empty>没有待核验的实名登记。</Empty>
      ) : (
        <DataTable head={["用户", "姓名", "证件号", "提交时间", "操作"]}>
          {items.map((item) => (
            <tr key={item.userId}>
              <td>{item.nickname}</td>
              <td>{item.nameMasked}</td>
              <td className="small">{item.idNumberMasked}</td>
              <td className="small muted">{formatDateTime(item.submittedAt)}</td>
              <td>
                <button type="button" className="adm-btn small" onClick={() => setTarget(item)}>
                  核验
                </button>
              </td>
            </tr>
          ))}
        </DataTable>
      ))}
      {notice && <Notice onClose={() => setNotice(null)}>{notice}</Notice>}
      {target && (
        <IdentityModal
          item={target}
          onClose={() => setTarget(null)}
          onDone={(message) => {
            setTarget(null);
            setNotice(message);
            queue.reload();
          }}
        />
      )}
    </article>
  );
}

function IdentityModal({ item, onClose, onDone }) {
  const [decision, setDecision] = useState("APPROVE");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      await api.adminReviewIdentity(item.userId, {
        decision,
        reason: reason.trim() || undefined,
      });
      onDone(decision === "APPROVE" ? "已通过核验，该用户现在可以发布礼服。" : "已驳回，用户可修改后重新提交。");
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={`实名核验 · ${item.nickname}`}
      subtitle={`提交于 ${formatDateTime(item.submittedAt)}`}
      onClose={onClose}
    >
      <div className="adm-form">
        <dl className="adm-facts">
          <div>
            <dt>姓名</dt>
            <dd>{item.nameMasked}</dd>
          </div>
          <div>
            <dt>证件号</dt>
            <dd>{item.idNumberMasked}</dd>
          </div>
        </dl>
        <p className="muted small">页面不显示完整号码；如需核对，请联系用户提供证件原件照片。</p>
        <label>
          结论
          <select className="adm-input" value={decision} onChange={(event) => setDecision(event.target.value)}>
            <option value="APPROVE">通过</option>
            <option value="REJECT">驳回</option>
          </select>
        </label>
        <label>
          {decision === "REJECT" ? "驳回原因（必填，会展示给用户）" : "备注（可选，会展示给用户）"}
          <textarea className="adm-input" rows={2} value={reason} onChange={(event) => setReason(event.target.value)} />
        </label>
        <ErrorNote error={error} />
        <div className="adm-form-actions">
          <TwoStepButton
            label="提交裁决"
            confirmLabel="确认提交？"
            disabled={busy || (decision === "REJECT" && reason.trim().length < 2)}
            onConfirm={submit}
          />
          <button type="button" className="adm-btn ghost" onClick={onClose}>
            取消
          </button>
        </div>
      </div>
    </Modal>
  );
}
