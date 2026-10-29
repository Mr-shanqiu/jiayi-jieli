import React, { useCallback, useEffect, useState } from "react";
import { CircleNotch, Scales, WarningCircle } from "@phosphor-icons/react";
import { api, ApiError } from "../api/client.js";
import { formatFen } from "./DressCard.jsx";
import { PhotoPicker } from "./Fulfillment.jsx";

/**
 * 争议面板（T-12）。
 *
 * 原则：
 * - 金额都来自服务端：上限、保留、方案由后端计算，前端只负责显示与提交明确数字。
 * - 方案按版本展示；接受必须指向某一版，旧版本显示“已被新版本取代”。
 * - 不把一方的同意显示成“已达成一致”，必须双方接受同一版本。
 * - 14 天截止时间、法律保全状态都直接显示，不做模糊化。
 */

const TYPE_LABELS = { DAMAGE: "损坏", LOSS: "遗失", QUALITY: "质量问题", DELIVERY: "交付问题" };
const STATE_LABELS = {
  OPEN: "待协商",
  NEGOTIATING: "协商中",
  AGREED: "已达成一致",
  REFUNDING: "退款处理中",
  RESOLVED: "已结案",
  EXTERNAL_HOLD: "法律保全中",
};
const ROLE_LABELS = { OWNER: "衣主", BORROWER: "借用者", STAFF: "客服" };

/** 结案口径用中文说明，不直接把内部代号给用户看。 */
function resolutionLabel(resolution, state) {
  if (!resolution) return STATE_LABELS[state] ?? state;
  const agreed = /^AGREED_V(\d+)$/.exec(resolution);
  if (agreed) return `已按方案 V${agreed[1]} 达成一致，资金按方案处理`;
  const known = {
    DEADLINE_RELEASED: "14 天到期未达成一致，保留押金已退回",
    REJECT_CLAIM: "客服处理：不支持主张，保留押金退回",
    RETURN_TO_PARTIES: "客服退回：由双方继续协商",
  };
  return known[resolution] ?? resolution;
}

function formatDateTime(iso) {
  if (!iso) return "";
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(iso));
}

function messageFor(err, fallback) {
  if (err instanceof ApiError) {
    if (err.code === "VERSION_CONFLICT") return "方案刚刚有变化，已为你刷新，请在最新版本上重新确认。";
    return err.message;
  }
  return fallback;
}

/** 拉取争议并渲染；没有争议时按角色显示“提出问题”的入口。
 *  refreshKey 变化（例如订单版本推进、同区块其它操作完成）时重新拉取，
 *  避免兄弟面板（验收主张）刚创建争议、本面板还停留在旧快照。 */
export function DisputePanel({ orderId, role, canOpen, onChanged, refreshKey = 0 }) {
  const [data, setData] = useState(null);
  const [state, setState] = useState("loading");
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);
  const [proposalOpen, setProposalOpen] = useState(false);
  const [evidenceOpen, setEvidenceOpen] = useState(false);

  const load = useCallback(async () => {
    setState("loading");
    setError(null);
    try {
      const result = await api.orderDispute(orderId);
      setData(result.data);
      setState("ready");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "读取争议信息失败。");
      setState("error");
    }
  }, [orderId]);

  useEffect(() => {
    load();
  }, [load, refreshKey]);

  async function run(action, successMessage) {
    setBusy(true);
    setError(null);
    try {
      await action();
      if (successMessage) setNotice(successMessage);
      await load();
      onChanged?.();
    } catch (err) {
      setError(messageFor(err, "操作失败，请重试。"));
      if (err instanceof ApiError && (err.code === "VERSION_CONFLICT" || err.code === "ORDER_STATE_CONFLICT")) await load();
    } finally {
      setBusy(false);
    }
  }

  if (state === "loading") return <p className="muted small">正在读取争议信息…</p>;
  if (state === "error") {
    return (
      <p className="muted small">
        {error}
        <button className="text-link" onClick={load}>
          重试
        </button>
      </p>
    );
  }

  const dispute = data?.dispute;
  if (!dispute) {
    if (!canOpen) return <p className="muted small">这笔订单还没有争议记录。</p>;
    return (
      <OpenDisputeForm
        orderId={orderId}
        role={role}
        onCreated={() => {
          load();
          onChanged?.();
        }}
      />
    );
  }

  const proposals = data.proposals ?? [];
  const latest = proposals.find((item) => !item.superseded) ?? proposals[0];
  const myAcceptedAt = role === "OWNER" ? latest?.ownerAcceptedAt : latest?.borrowerAcceptedAt;
  const counterpartAcceptedAt = role === "OWNER" ? latest?.borrowerAcceptedAt : latest?.ownerAcceptedAt;
  const closed = ["RESOLVED", "AGREED", "REFUNDING"].includes(dispute.state);
  const hoursLeft = Math.round((new Date(dispute.resolutionDueAt).getTime() - Date.now()) / 3600_000);

  return (
    <div className="dispute-panel">
      <div className="dispute-head">
        <h4>
          <Scales size={16} /> 争议处理 · {TYPE_LABELS[dispute.type] ?? dispute.type}
        </h4>
        <span className={`dispute-state ds-${dispute.state.toLowerCase()}`}>{STATE_LABELS[dispute.state] ?? dispute.state}</span>
      </div>
      <p className="muted small">
        主张 ¥{formatFen(dispute.requestedFen)} · 已保留押金 ¥{formatFen(dispute.reservedFen)} ·{" "}
        {closed ? `处理结果：${resolutionLabel(dispute.resolution, dispute.state)}` : `${formatDateTime(dispute.resolutionDueAt)} 截止（${hoursLeft > 0 ? `还剩 ${hoursLeft} 小时` : "已到期"}）`}
      </p>
      {dispute.legalHold && (
        <p className="notice small">
          法律保全：{dispute.legalHold.reference}（{dispute.legalHold.scope}）
          {dispute.legalHold.reviewed
            ? ` · 已复核，复审截止 ${formatDateTime(dispute.legalHold.reviewDueAt)}`
            : " · 等待第二人复核，复核前仍按 14 天规则处理"}
        </p>
      )}
      {!closed && (
        <p className="muted small">
          争议资金只处理本单押金；没有从银行卡额外扣款的能力。14 天内未达成一致且无有效法律保全时，保留押金会退回。
        </p>
      )}

      {notice && (
        <p className="form-success small" role="status">
          {notice}
        </p>
      )}
      {error && (
        <p className="form-error small" role="alert">
          {error}
        </p>
      )}

      {proposals.length > 0 && (
        <div className="proposal-list">
          <h5>方案记录</h5>
          <ol>
            {proposals.map((proposal) => {
              const isLatest = latest && proposal.version === latest.version;
              return (
                <li key={proposal.version} className={proposal.superseded ? "superseded" : isLatest ? "latest" : ""}>
                  <div className="proposal-head">
                    <strong>方案 V{proposal.version}</strong>
                    <span className="muted small">
                      {ROLE_LABELS[proposal.proposedByRole] ?? "参与方"}提出 · {formatDateTime(proposal.createdAt)}
                    </span>
                  </div>
                  <p>
                    赔付 ¥{formatFen(proposal.compensationFen)} · 退还押金 ¥{formatFen(proposal.refundFen)}
                  </p>
                  {proposal.rationale && <p className="muted small">{proposal.rationale}</p>}
                  <p className="muted small">
                    衣主：{proposal.ownerAcceptedAt ? `已接受（${formatDateTime(proposal.ownerAcceptedAt)}）` : "未表态"} · 借用者：
                    {proposal.borrowerAcceptedAt ? `已接受（${formatDateTime(proposal.borrowerAcceptedAt)}）` : "未表态"}
                    {proposal.superseded && " · 已被新版本取代"}
                  </p>
                  {isLatest && !closed && (
                    <div className="proposal-actions">
                      <button
                        className="button primary small"
                        disabled={busy || !!myAcceptedAt || !!proposal.superseded}
                        onClick={() =>
                          run(
                            () => api.acceptDisputeProposal(dispute.id, proposal.version, { proposalVersion: proposal.version, role }),
                            counterpartAcceptedAt ? "双方已接受同一版本，方案生效。" : "已接受这一版方案，等待对方明确接受同一版本。",
                          )
                        }
                      >
                        {myAcceptedAt ? "已接受这一版" : "接受这一版"}
                      </button>
                      <button
                        className="button secondary small"
                        disabled={busy || !!myAcceptedAt}
                        onClick={() =>
                          run(
                            () =>
                              api.rejectDisputeProposal(dispute.id, proposal.version, {
                                proposalVersion: proposal.version,
                                role,
                                reason: "暂不接受这个金额，需要继续协商。",
                              }),
                            "已拒绝这一版方案，可以提出新方案。",
                          )
                        }
                      >
                        不接受
                      </button>
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
        </div>
      )}

      {!closed && (
        <div className="dispute-actions">
          <button className="text-link" onClick={() => setProposalOpen(!proposalOpen)} disabled={busy}>
            {proposalOpen ? "收起方案表单" : "提出新方案"}
          </button>
          <button className="text-link" onClick={() => setEvidenceOpen(!evidenceOpen)} disabled={busy}>
            {evidenceOpen ? "收起补充证据" : "补充证据"}
          </button>
        </div>
      )}

      {proposalOpen && !closed && (
        <ProposalForm
          dispute={dispute}
          role={role}
          busy={busy}
          onSubmit={(payload) =>
            run(async () => {
              await api.proposeDispute(dispute.id, { ...payload, proposedByRole: role });
              setProposalOpen(false);
            }, "新方案已提交，等待对方明确接受。")
          }
        />
      )}

      {evidenceOpen && !closed && (
        <EvidenceForm
          dispute={dispute}
          role={role}
          busy={busy}
          onSubmit={(payload) =>
            run(async () => {
              await api.appendDisputeEvidence(dispute.id, { ...payload, role });
              setEvidenceOpen(false);
            }, "证据已提交。")
          }
        />
      )}

      {data.evidence?.length > 0 && (
        <details className="dispute-evidence">
          <summary>证据记录（{data.evidence.length} 条）</summary>
          <ul>
            {data.evidence.map((item) => (
              <li key={item.id}>
                <span className="muted small">
                  {ROLE_LABELS[item.submittedByRole] ?? "参与方"} · {formatDateTime(item.createdAt)} · {item.assetCount} 张照片
                </span>
                {item.statement ? <p>{item.statement}</p> : <p className="muted small">对方证据仅对客服开放查看。</p>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

/** 没有争议时：按角色提供发起入口（质量问题时借用者也能提）。 */
function OpenDisputeForm({ orderId, role, onCreated }) {
  const [open, setOpen] = useState(false);
  const [type, setType] = useState("QUALITY");
  const [requestedFen, setRequestedFen] = useState("");
  const [description, setDescription] = useState("");
  const [evidenceIds, setEvidenceIds] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  async function submit(event) {
    event.preventDefault();
    setError(null);
    const fen = Math.round(Number(requestedFen) * 100);
    if (!Number.isFinite(fen) || fen <= 0) {
      setError("请填写主张金额。");
      return;
    }
    if (description.trim().length < 10) {
      setError("请描述问题（至少 10 字）。");
      return;
    }
    if (evidenceIds.length < 2) {
      setError("至少需要 2 张证据照片。");
      return;
    }
    setBusy(true);
    try {
      await api.openDispute(orderId, {
        type,
        requestedFen: fen,
        description: description.trim(),
        evidenceAssetIds: evidenceIds,
      });
      setOpen(false);
      onCreated();
    } catch (err) {
      setError(messageFor(err, "提交失败，请重试。"));
    } finally {
      setBusy(false);
    }
  }

  if (!open) {
    return (
      <button className="text-link" onClick={() => setOpen(true)}>
        <WarningCircle size={14} /> 对这次履约有异议
      </button>
    );
  }

  return (
    <form className="fulfill-form dispute-open" onSubmit={submit}>
      <h4>提交争议</h4>
      <p className="muted small">
        平台只处理本单押金范围内的直接损失；不是保险，也不支持精神损失或额外惩罚金。提交后会保留主张金额对应的押金，
        其余押金立即退回借用者。
      </p>
      <div className="form-grid">
        <label>
          问题类型
          <select value={type} onChange={(event) => setType(event.target.value)}>
            {/* 损坏/遗失只能由衣主主张；借用者的入口只开放质量问题。 */}
            {role === "OWNER" && <option value="DAMAGE">损坏</option>}
            {role === "OWNER" && <option value="LOSS">遗失</option>}
            <option value="QUALITY">质量问题</option>
          </select>
        </label>
        <label>
          主张金额（元）
          <input type="number" min="0" step="0.01" value={requestedFen} onChange={(event) => setRequestedFen(event.target.value)} />
        </label>
      </div>
      <label>
        问题说明（至少 10 字）
        <textarea rows={3} maxLength={1000} value={description} onChange={(event) => setDescription(event.target.value)} />
      </label>
      <PhotoPicker value={evidenceIds} onChange={setEvidenceIds} purpose="DISPUTE" min={2} label="证据照片（前后对比）" />
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <div className="form-actions">
        <button className="button primary" disabled={busy}>
          {busy ? <CircleNotch size={16} className="spin" /> : null} 提交争议
        </button>
        <button type="button" className="button secondary" onClick={() => setOpen(false)} disabled={busy}>
          取消
        </button>
      </div>
    </form>
  );
}

function ProposalForm({ dispute, role, busy, onSubmit }) {
  const [compensation, setCompensation] = useState("");
  const [refund, setRefund] = useState("");
  const [rationale, setRationale] = useState("");
  const [error, setError] = useState(null);

  function submit(event) {
    event.preventDefault();
    setError(null);
    const compensationFen = Math.round(Number(compensation || 0) * 100);
    const refundFen = Math.round(Number(refund || 0) * 100);
    if (compensationFen + refundFen <= 0) {
      setError("方案里至少要有一个明确金额。");
      return;
    }
    if (compensationFen + refundFen > dispute.reservedFen) {
      setError(`方案总额不能超过已保留押金 ¥${formatFen(dispute.reservedFen)}。`);
      return;
    }
    if (rationale.trim().length < 10) {
      setError("请说明方案依据（至少 10 字）。");
      return;
    }
    onSubmit({ compensationFen, refundFen, rationale: rationale.trim(), proposedByRole: role });
  }

  return (
    <form className="fulfill-form dispute-proposal" onSubmit={submit}>
      <h5>提出新方案</h5>
      <p className="muted small">
        已保留押金 ¥{formatFen(dispute.reservedFen)}。新方案提交后，之前版本的同意全部失效，必须双方重新接受同一版本。
      </p>
      <div className="form-grid">
        <label>
          赔付给衣主（元）
          <input type="number" min="0" step="0.01" value={compensation} onChange={(event) => setCompensation(event.target.value)} />
        </label>
        <label>
          退还借用者（元）
          <input type="number" min="0" step="0.01" value={refund} onChange={(event) => setRefund(event.target.value)} />
        </label>
      </div>
      <label>
        方案依据（至少 10 字）
        <textarea rows={3} maxLength={500} value={rationale} onChange={(event) => setRationale(event.target.value)} />
      </label>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <button className="button primary" disabled={busy}>
        {busy ? <CircleNotch size={16} className="spin" /> : null} 提交方案
      </button>
    </form>
  );
}

function EvidenceForm({ role, busy, onSubmit }) {
  const [statement, setStatement] = useState("");
  const [assetIds, setAssetIds] = useState([]);
  const [error, setError] = useState(null);

  function submit(event) {
    event.preventDefault();
    setError(null);
    if (statement.trim().length < 2) {
      setError("请填写说明。");
      return;
    }
    if (assetIds.length < 1) {
      setError("请上传证据照片。");
      return;
    }
    onSubmit({ statement: statement.trim(), assetIds, role });
  }

  return (
    <form className="fulfill-form dispute-evidence-form" onSubmit={submit}>
      <h5>补充证据</h5>
      <label>
        说明
        <textarea rows={2} maxLength={1000} value={statement} onChange={(event) => setStatement(event.target.value)} />
      </label>
      <PhotoPicker value={assetIds} onChange={setAssetIds} purpose="DISPUTE" min={1} label="补充照片" />
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <button className="button primary" disabled={busy}>
        {busy ? <CircleNotch size={16} className="spin" /> : null} 提交证据
      </button>
    </form>
  );
}
