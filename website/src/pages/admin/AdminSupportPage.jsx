import React, { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api } from "../../api/client.js";
import { PhotoPicker } from "../../components/Fulfillment.jsx";
import { useAdmin, hasRole } from "./AdminLayout.jsx";
import {
  Badge,
  DataTable,
  Empty,
  ErrorNote,
  Loading,
  Modal,
  Notice,
  RefreshButton,
  StateBadge,
  TwoStepButton,
  formatDateTime,
  useAsync,
} from "./shared.jsx";

const TABS = [
  { key: "disputes", label: "争议处理", roles: ["SUPPORT", "FINANCE"] },
  { key: "cleaning", label: "清洗审核", roles: ["REVIEWER", "SUPPORT", "FINANCE"] },
  { key: "reports", label: "举报", roles: ["SUPPORT"] },
  { key: "cases", label: "案件队列", roles: ["SUPPORT", "FINANCE", "REVIEWER"] },
];

/**
 * 客服工作台：争议（含法律保全）、清洗凭证、举报与案件队列。
 * 双人复核与敏感审计在服务端强制，这里的表单只做必要的输入校验。
 */
export function AdminSupportPage() {
  const { roles } = useAdmin();
  const [params, setParams] = useSearchParams();
  const available = TABS.filter((tab) => tab.roles.some((role) => hasRole(roles, role)));
  const requested = params.get("tab");
  const active = available.some((tab) => tab.key === requested) ? requested : available[0]?.key ?? "cases";

  return (
    <section className="adm-page">
      <header className="adm-page-head">
        <div>
          <h1>客服工作台</h1>
          <p className="muted">争议、清洗、举报与案件。资金类案件需要财务角色；法律保全读取将留痕。</p>
        </div>
      </header>
      <div className="adm-tabs">
        {available.map((tab) => (
          <button
            key={tab.key}
            type="button"
            className={active === tab.key ? "active" : ""}
            onClick={() => setParams({ tab: tab.key })}
          >
            {tab.label}
          </button>
        ))}
      </div>
      {active === "disputes" && <DisputesPanel roles={roles} />}
      {active === "cleaning" && <CleaningPanel roles={roles} />}
      {active === "reports" && <ReportsPanel />}
      {active === "cases" && <CasesPanel roles={roles} />}
    </section>
  );
}

function DisputesPanel({ roles }) {
  const list = useAsync(() => api.adminDisputes({}), []);
  const [resolveTarget, setResolveTarget] = useState(null);
  const [holdTarget, setHoldTarget] = useState(null);
  const [reviewTarget, setReviewTarget] = useState(null);
  const [notice, setNotice] = useState(null);

  return (
    <>
      <RefreshButton onClick={list.reload} busy={list.loading} />
      <ErrorNote error={list.error} onRetry={list.reload} />
      {list.loading && !list.data && <Loading />}
      {list.data && (list.data.data.items.length === 0 ? (
        <Empty>没有进行中的争议。</Empty>
      ) : (
        <DataTable head={["订单号", "类型", "状态", "准备金", "开启时间", "截止", "操作"]}>
          {list.data.data.items.map((item) => (
            <tr key={item.id}>
              <td className="mono">{item.orderNo}</td>
              <td className="small">{item.type}</td>
              <td>
                <StateBadge state={item.state} />
                {item.legalHoldReference && <Badge tone="warn">保全中</Badge>}
              </td>
              <td>{item.reservedFen != null ? `¥${(item.reservedFen / 100).toFixed(2)}` : "—"}</td>
              <td className="small muted">{formatDateTime(item.openedAt)}</td>
              <td className="small muted">{formatDateTime(item.resolutionDueAt)}</td>
              <td className="adm-row-actions">
                {hasRole(roles, "SUPPORT") && !["AGREED", "REFUNDING"].includes(item.state) && (
                  <button type="button" className="adm-btn small" onClick={() => setResolveTarget(item)}>
                    裁决
                  </button>
                )}
                <button type="button" className="adm-btn small" onClick={() => setHoldTarget(item)}>
                  法律保全
                </button>
                <button type="button" className="adm-btn small" onClick={() => setReviewTarget(item)}>
                  保全复审
                </button>
              </td>
            </tr>
          ))}
        </DataTable>
      ))}
      {notice && <Notice onClose={() => setNotice(null)}>{notice}</Notice>}
      {resolveTarget && (
        <ResolveDisputeModal
          dispute={resolveTarget}
          onClose={() => setResolveTarget(null)}
          onDone={(message) => {
            setResolveTarget(null);
            setNotice(message);
            list.reload();
          }}
        />
      )}
      {holdTarget && (
        <LegalHoldModal
          dispute={holdTarget}
          onClose={() => setHoldTarget(null)}
          onDone={(message) => {
            setHoldTarget(null);
            setNotice(message);
            list.reload();
          }}
        />
      )}
      {reviewTarget && (
        <LegalHoldReviewModal
          dispute={reviewTarget}
          onClose={() => setReviewTarget(null)}
          onDone={(message) => {
            setReviewTarget(null);
            setNotice(message);
            list.reload();
          }}
        />
      )}
    </>
  );
}

function ResolveDisputeModal({ dispute, onClose, onDone }) {
  const [decision, setDecision] = useState("SUPPORT_CLAIM");
  const [rationale, setRationale] = useState("");
  const [compensationFen, setCompensationFen] = useState("");
  const [normalWear, setNormalWear] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      const payload = {
        decision,
        rationale: rationale.trim(),
        normalWearOrCleaningCovered: normalWear,
      };
      if (decision === "SUPPORT_CLAIM" && compensationFen.trim()) {
        payload.approvedCompensationFen = Math.round(Number(compensationFen) * 100);
      }
      await api.adminResolveDispute(dispute.id, payload);
      onDone("争议裁决已提交，双方会收到通知。");
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={`裁决争议 · ${dispute.orderNo}`} onClose={onClose}>
      <div className="adm-form">
        <label>
          裁决方向
          <select className="adm-input" value={decision} onChange={(event) => setDecision(event.target.value)}>
            <option value="SUPPORT_CLAIM">支持索赔</option>
            <option value="REJECT_CLAIM">驳回索赔</option>
            <option value="RETURN_TO_PARTIES">退回双方继续协商</option>
          </select>
        </label>
        {decision === "SUPPORT_CLAIM" && (
          <label>
            批准补偿金额（元，可留空仅按保证金处理）
            <input
              className="adm-input"
              inputMode="decimal"
              placeholder="例如 120.00"
              value={compensationFen}
              onChange={(event) => setCompensationFen(event.target.value)}
            />
          </label>
        )}
        <label className="adm-check">
          <input type="checkbox" checked={normalWear} onChange={(event) => setNormalWear(event.target.checked)} />
          属于正常损耗或已由清洗费覆盖（避免二次分配）
        </label>
        <label>
          处理依据（≥10 字，将同步给双方）
          <textarea
            className="adm-input"
            rows={3}
            value={rationale}
            onChange={(event) => setRationale(event.target.value)}
            placeholder="说明证据与条款依据"
          />
        </label>
        <ErrorNote error={error} />
        <div className="adm-form-actions">
          <TwoStepButton
            label="提交裁决"
            confirmLabel="确认提交裁决？"
            disabled={busy || rationale.trim().length < 10}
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

function LegalHoldModal({ dispute, onClose, onDone }) {
  const [reference, setReference] = useState("");
  const [scope, setScope] = useState("");
  const [reviewDueAt, setReviewDueAt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      await api.adminLegalHold(dispute.id, {
        reference: reference.trim(),
        scope: scope.trim(),
        reviewDueAt: new Date(reviewDueAt).toISOString(),
      });
      onDone("法律保全已登记，保全期间将冻结自动处理。");
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={`登记法律保全 · ${dispute.orderNo}`} subtitle="保全冻结自动处理；复审时间必须在未来，到期未复审自动失效。" onClose={onClose}>
      <div className="adm-form">
        <label>
          依据编号（≥4 字）
          <input className="adm-input" value={reference} onChange={(event) => setReference(event.target.value)} placeholder="例如：（2026）杭西民初 1234 号 / 客服工单 88xxxx" />
        </label>
        <label>
          保全范围（≥4 字）
          <input className="adm-input" value={scope} onChange={(event) => setScope(event.target.value)} placeholder="例如：争议全部资金与沟通记录" />
        </label>
        <label>
          复审时间
          <input type="datetime-local" className="adm-input" value={reviewDueAt} onChange={(event) => setReviewDueAt(event.target.value)} />
        </label>
        <ErrorNote error={error} />
        <div className="adm-form-actions">
          <TwoStepButton
            label="登记保全"
            confirmLabel="确认登记？"
            disabled={busy || reference.trim().length < 4 || scope.trim().length < 4 || !reviewDueAt}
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

function LegalHoldReviewModal({ dispute, onClose, onDone }) {
  const [decision, setDecision] = useState("APPROVE");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      await api.adminLegalHoldReview(dispute.id, { decision, note: note.trim() || undefined });
      onDone(decision === "APPROVE" ? "保全复审通过，将继续冻结。" : "保全复审驳回，冻结将解除。");
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={`保全复审 · ${dispute.orderNo}`} onClose={onClose}>
      <div className="adm-form">
        <label>
          复审结论
          <select className="adm-input" value={decision} onChange={(event) => setDecision(event.target.value)}>
            <option value="APPROVE">通过（继续冻结）</option>
            <option value="REJECT">驳回（解除冻结）</option>
          </select>
        </label>
        <label>
          备注（可选）
          <textarea className="adm-input" rows={2} value={note} onChange={(event) => setNote(event.target.value)} />
        </label>
        <ErrorNote error={error} />
        <div className="adm-form-actions">
          <TwoStepButton label="提交复审" confirmLabel="确认提交？" disabled={busy} onConfirm={submit} />
          <button type="button" className="adm-btn ghost" onClick={onClose}>
            取消
          </button>
        </div>
      </div>
    </Modal>
  );
}

function CleaningPanel({ roles }) {
  const list = useAsync(() => api.adminCleaningRecords({}), []);
  const [target, setTarget] = useState(null);
  const [notice, setNotice] = useState(null);

  return (
    <>
      <RefreshButton onClick={list.reload} busy={list.loading} />
      <ErrorNote error={list.error} onRetry={list.reload} />
      {list.loading && !list.data && <Loading />}
      {list.data && (list.data.data.items.length === 0 ? (
        <Empty>没有待审核的清洗凭证。</Empty>
      ) : (
        <DataTable head={["订单号", "商户", "服务日期", "申报金额", "凭证号", "提交时间", "操作"]}>
          {list.data.data.items.map((item) => (
            <tr key={item.id}>
              <td className="mono">{item.orderNo}</td>
              <td>{item.merchantName ?? "—"}</td>
              <td className="small">{item.serviceDate ?? "—"}</td>
              <td>{item.actualFen != null ? `¥${(item.actualFen / 100).toFixed(2)}` : "—"}</td>
              <td className="mono small">{item.submissionNo ?? "—"}</td>
              <td className="small muted">{formatDateTime(item.createdAt)}</td>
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
        <CleaningReviewModal
          record={target}
          onClose={() => setTarget(null)}
          onDone={(message) => {
            setTarget(null);
            setNotice(message);
            list.reload();
          }}
        />
      )}
    </>
  );
}

function CleaningReviewModal({ record, onClose, onDone }) {
  const [decision, setDecision] = useState("APPROVE");
  const [approvedYuan, setApprovedYuan] = useState(record.actualFen != null ? String(record.actualFen / 100) : "");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      if (decision === "APPROVE") {
        await api.adminReviewCleaning(record.id, {
          decision,
          approvedFen: Math.round(Number(approvedYuan) * 100),
        });
        onDone("清洗凭证已批准，将进入结算。");
      } else {
        await api.adminReviewCleaning(record.id, { decision, note: note.trim() || undefined });
        onDone("清洗凭证已驳回，衣主会收到补充说明。");
      }
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={`清洗凭证审核 · ${record.orderNo}`} onClose={onClose}>
      <div className="adm-form">
        <label>
          结论
          <select className="adm-input" value={decision} onChange={(event) => setDecision(event.target.value)}>
            <option value="APPROVE">批准（按核准金额结算）</option>
            <option value="REJECT">驳回（要求补充凭证）</option>
          </select>
        </label>
        {decision === "APPROVE" && (
          <label>
            核准金额（元）
            <input className="adm-input" inputMode="decimal" value={approvedYuan} onChange={(event) => setApprovedYuan(event.target.value)} />
          </label>
        )}
        {decision === "REJECT" && (
          <label>
            驳回说明
            <textarea className="adm-input" rows={2} value={note} onChange={(event) => setNote(event.target.value)} />
          </label>
        )}
        <ErrorNote error={error} />
        <div className="adm-form-actions">
          <TwoStepButton
            label="提交"
            confirmLabel="确认提交？"
            disabled={busy || (decision === "APPROVE" && !(Number(approvedYuan) >= 0))}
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

function ReportsPanel() {
  const list = useAsync(() => api.adminReports({}), []);
  const [target, setTarget] = useState(null);
  const [notice, setNotice] = useState(null);
  const [decision, setDecision] = useState("RESOLVED");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      await api.adminResolveReport(target.id, { decision, reason: reason.trim() });
      setTarget(null);
      setReason("");
      setNotice("举报已处理。");
      list.reload();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <RefreshButton onClick={list.reload} busy={list.loading} />
      <ErrorNote error={list.error} onRetry={list.reload} />
      {list.loading && !list.data && <Loading />}
      {list.data && (list.data.data.length === 0 ? (
        <Empty>没有待处理的举报。</Empty>
      ) : (
        <DataTable head={["类型", "内容", "举报人", "订单号", "礼服", "时间", "操作"]}>
          {list.data.data.map((item) => (
            <tr key={item.id}>
              <td className="small">{item.reasonCode}</td>
              <td className="small" style={{ maxWidth: 260 }}>{item.text ?? "—"}</td>
              <td>{item.reporter.nickname}</td>
              <td className="mono small">{item.orderNo ?? "—"}</td>
              <td className="small muted">{item.dressTitle ?? "—"}</td>
              <td className="small muted">{formatDateTime(item.createdAt)}</td>
              <td>
                <button type="button" className="adm-btn small" onClick={() => setTarget(item)}>
                  处理
                </button>
              </td>
            </tr>
          ))}
        </DataTable>
      ))}
      {notice && <Notice onClose={() => setNotice(null)}>{notice}</Notice>}
      {target && (
        <Modal title="处理举报" onClose={() => setTarget(null)}>
          <div className="adm-form">
            <label>
              结论
              <select className="adm-input" value={decision} onChange={(event) => setDecision(event.target.value)}>
                <option value="RESOLVED">成立并已处置</option>
                <option value="DISMISSED">不成立 / 证据不足</option>
              </select>
            </label>
            <label>
              处理说明（≥5 字）
              <textarea className="adm-input" rows={2} value={reason} onChange={(event) => setReason(event.target.value)} />
            </label>
            <ErrorNote error={error} />
            <div className="adm-form-actions">
              <TwoStepButton label="提交" confirmLabel="确认提交？" disabled={busy || reason.trim().length < 5} onConfirm={submit} />
              <button type="button" className="adm-btn ghost" onClick={() => setTarget(null)}>
                取消
              </button>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}

function CasesPanel({ roles }) {
  const [filter, setFilter] = useState("");
  const [typeFilter, setTypeFilter] = useState("");
  const [onlyMine, setOnlyMine] = useState(false);
  const list = useAsync(
    () => api.adminCases({ state: filter || undefined, type: typeFilter || undefined, assignedToMe: onlyMine ? "1" : undefined }),
    [filter, typeFilter, onlyMine],
  );
  const [target, setTarget] = useState(null);
  const [notice, setNotice] = useState(null);

  return (
    <>
      <div className="adm-searchbar">
        <select className="adm-input" value={filter} onChange={(event) => setFilter(event.target.value)}>
          <option value="">全部状态</option>
          <option value="OPEN">待处理</option>
          <option value="ASSIGNED">处理中</option>
        </select>
        <input
          className="adm-input"
          placeholder="类型（如 REFUND_RETRY / RETURN_RECEIPT_UNVERIFIED）"
          value={typeFilter}
          onChange={(event) => setTypeFilter(event.target.value)}
        />
        <label className="adm-check inline">
          <input type="checkbox" checked={onlyMine} onChange={(event) => setOnlyMine(event.target.checked)} /> 仅看我负责的
        </label>
        <RefreshButton onClick={list.reload} busy={list.loading} />
      </div>
      <ErrorNote error={list.error} onRetry={list.reload} />
      {list.loading && !list.data && <Loading />}
      {list.data && (list.data.data.length === 0 ? (
        <Empty>没有符合条件的案件。</Empty>
      ) : (
        <DataTable head={["类型", "优先级", "状态", "关联对象", "截止", "负责人", "操作"]}>
          {list.data.data.map((item) => (
            <tr key={item.id}>
              <td className="small">{item.type}</td>
              <td>
                <Badge tone={item.priority <= 10 ? "danger" : item.priority <= 50 ? "warn" : "neutral"}>{item.priority}</Badge>
              </td>
              <td>
                <StateBadge state={item.state} />
                {item.resolution && <span className="muted small"> {item.resolution}</span>}
              </td>
              <td className="small">{item.resourceLabel ?? item.resourceId ?? "—"}</td>
              <td className="small muted">{formatDateTime(item.dueAt)}</td>
              <td className="small">{item.assignedTo?.nickname ?? "—"}</td>
              <td>
                {(item.state === "OPEN" || item.state === "ASSIGNED") && (
                  <button type="button" className="adm-btn small" onClick={() => setTarget(item)}>
                    结案
                  </button>
                )}
              </td>
            </tr>
          ))}
        </DataTable>
      ))}
      {notice && <Notice onClose={() => setNotice(null)}>{notice}</Notice>}
      {target && (
        <ResolveCaseModal
          item={target}
          roles={roles}
          onClose={() => setTarget(null)}
          onDone={(message) => {
            setTarget(null);
            setNotice(message);
            list.reload();
          }}
        />
      )}
    </>
  );
}

function ResolveCaseModal({ item, roles, onClose, onDone }) {
  const financeType = ["REFUND_RETRY", "SETTLEMENT_BLOCKED", "COMPENSATION_PAYOUT", "RECON_DIFF"].includes(item.type);
  const [resolutionCode, setResolutionCode] = useState(financeType ? "LOCAL_FOLLOWUP" : "HANDLED");
  const [reason, setReason] = useState("");
  const [evidenceIds, setEvidenceIds] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const eligibilityFlow =
    (item.type === "SETTLEMENT_BLOCKED" || item.type === "COMPENSATION_PAYOUT") && hasRole(roles, "FINANCE");

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      const payload = { resolutionCode: resolutionCode.trim(), reason: reason.trim() };
      if (evidenceIds.length) payload.evidenceIds = evidenceIds;
      const result = await api.adminResolveCase(item.id, payload);
      onDone(
        resolutionCode === "ELIGIBILITY_CONFIRMED"
          ? "资格已人工核验，结算已进入处理中；案件关结。"
          : "案件已结案。",
      );
      void result;
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={`案件结案 · ${item.type}`} subtitle={item.resourceLabel ? `关联：${item.resourceLabel}` : undefined} onClose={onClose}>
      <div className="adm-form">
        {eligibilityFlow && (
          <label className="adm-check">
            <input
              type="checkbox"
              checked={resolutionCode === "ELIGIBILITY_CONFIRMED"}
              onChange={(event) => setResolutionCode(event.target.checked ? "ELIGIBILITY_CONFIRMED" : "LOCAL_FOLLOWUP")}
            />
            以“收款人资格人工核验通过”结案（同时把结算推进到处理中）
          </label>
        )}
        {resolutionCode !== "ELIGIBILITY_CONFIRMED" && (
          <label>
            结案代码
            <input className="adm-input" value={resolutionCode} onChange={(event) => setResolutionCode(event.target.value)} />
          </label>
        )}
        <label>
          说明（≥5 字，写入审计与案件记录）
          <textarea className="adm-input" rows={3} value={reason} onChange={(event) => setReason(event.target.value)} />
        </label>
        <details className="adm-details">
          <summary>附加证据（可选）</summary>
          <PhotoPicker value={evidenceIds} onChange={setEvidenceIds} min={0} label="证据照片" />
        </details>
        <ErrorNote error={error} />
        <div className="adm-form-actions">
          <TwoStepButton label="结案" confirmLabel="确认结案？" disabled={busy || reason.trim().length < 5} onConfirm={submit} />
          <button type="button" className="adm-btn ghost" onClick={onClose}>
            取消
          </button>
        </div>
      </div>
    </Modal>
  );
}
