import React, { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api, ApiError } from "../../api/client.js";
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
  formatFen,
  useAsync,
} from "./shared.jsx";

const TABS = [
  { key: "refunds", label: "退款重试" },
  { key: "settlements", label: "结算队列" },
  { key: "reconciliation", label: "对账" },
];

const RECON_RESOLUTIONS = [
  ["CHANNEL_CONFIRMED", "渠道侧为准，已人工确认"],
  ["LOCAL_FOLLOWUP", "本地已跟进修复（走受控流程）"],
  ["DUPLICATE_ENTRY", "重复记录"],
  ["LOGGED", "仅记录，暂不处理"],
];

function shanghaiToday() {
  return new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
}

/**
 * 财务工作台：退款重试（同一业务单号）、结算阻断与资格核验、按日对账。
 * 页面不会提供任何“直接改金额/改状态”的入口；所有修复都走受控流程并留痕。
 */
export function AdminFinancePage() {
  const { roles } = useAdmin();
  const [params, setParams] = useSearchParams();
  const requested = params.get("tab");
  const active = TABS.some((tab) => tab.key === requested) ? requested : "refunds";

  if (!hasRole(roles, "FINANCE")) {
    return (
      <section className="adm-page">
        <Empty>财务工作台需要财务角色。</Empty>
      </section>
    );
  }

  return (
    <section className="adm-page">
      <header className="adm-page-head">
        <div>
          <h1>财务工作台</h1>
          <p className="muted">退款重试沿用原业务单号；结算阻断必须先完成资格人工核验；对账差异逐条留痕。</p>
        </div>
      </header>
      <div className="adm-tabs">
        {TABS.map((tab) => (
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
      {active === "refunds" && <RefundsPanel />}
      {active === "settlements" && <SettlementsPanel />}
      {active === "reconciliation" && <ReconciliationPanel />}
    </section>
  );
}

function RefundsPanel() {
  const [state, setState] = useState("");
  const list = useAsync(() => api.adminRefunds({ state: state || undefined }), [state]);
  const [target, setTarget] = useState(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);

  async function submitRetry() {
    setBusy(true);
    setError(null);
    try {
      const result = await api.adminRetryRefund(target.id, { reason: reason.trim() });
      setTarget(null);
      setReason("");
      setNotice(`退款重试结果：${result.data.state}（业务单号 ${result.data.merchantRefundNo}）`);
      list.reload();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="adm-searchbar">
        <select className="adm-input" value={state} onChange={(event) => setState(event.target.value)}>
          <option value="">全部状态</option>
          <option value="FAILED">FAILED</option>
          <option value="UNKNOWN">UNKNOWN</option>
          <option value="PROCESSING">PROCESSING</option>
          <option value="SUCCEEDED">SUCCEEDED</option>
        </select>
        <RefreshButton onClick={list.reload} busy={list.loading} />
      </div>
      <ErrorNote error={list.error} onRetry={list.reload} />
      {list.loading && !list.data && <Loading />}
      {list.data && (list.data.data.length === 0 ? (
        <Empty>没有退款记录。</Empty>
      ) : (
        <DataTable head={["订单号", "业务单号", "状态", "金额", "原因", "已等待", "最近错误", "操作"]}>
          {list.data.data.map((refund) => (
            <tr key={refund.id}>
              <td className="mono">{refund.orderNo}</td>
              <td className="mono small">{refund.merchantRefundNo}</td>
              <td>
                <StateBadge state={refund.state} /> {refund.highPriority && <Badge tone="danger">高优</Badge>}
              </td>
              <td>{formatFen(refund.totalFen)}</td>
              <td className="small muted">{refund.reasonCode}</td>
              <td className="small">{refund.ageHours}h</td>
              <td className="small muted">{refund.lastErrorCode ?? "—"}</td>
              <td>
                {refund.state !== "SUCCEEDED" && (
                  <button type="button" className="adm-btn small" onClick={() => setTarget(refund)}>
                    重试
                  </button>
                )}
              </td>
            </tr>
          ))}
        </DataTable>
      ))}
      {notice && <Notice onClose={() => setNotice(null)}>{notice}</Notice>}
      {target && (
        <Modal
          title={`退款重试 · ${target.orderNo}`}
          subtitle="重试沿用同一业务单号，不会创建新退款或释放已分配资金。"
          onClose={() => setTarget(null)}
        >
          <div className="adm-form">
            <label>
              重试理由（≥5 字，写入审计）
              <textarea className="adm-input" rows={3} value={reason} onChange={(event) => setReason(event.target.value)} />
            </label>
            <ErrorNote error={error} />
            <div className="adm-form-actions">
              <TwoStepButton label="提交重试" confirmLabel="确认重试？" disabled={busy || reason.trim().length < 5} onConfirm={submitRetry} />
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

function SettlementsPanel() {
  const [state, setState] = useState("");
  const list = useAsync(() => api.adminSettlements({ state: state || undefined }), [state]);
  const [eligibilityTarget, setEligibilityTarget] = useState(null);
  const [retryTarget, setRetryTarget] = useState(null);
  const [notice, setNotice] = useState(null);

  return (
    <>
      <div className="adm-searchbar">
        <select className="adm-input" value={state} onChange={(event) => setState(event.target.value)}>
          <option value="">全部状态</option>
          <option value="BLOCKED">BLOCKED（阻断）</option>
          <option value="PROCESSING">PROCESSING</option>
          <option value="SUCCEEDED">SUCCEEDED</option>
        </select>
        <RefreshButton onClick={list.reload} busy={list.loading} />
      </div>
      <ErrorNote error={list.error} onRetry={list.reload} />
      {list.loading && !list.data && <Loading />}
      {list.data && (list.data.data.length === 0 ? (
        <Empty>没有结算记录。</Empty>
      ) : (
        <DataTable head={["订单号", "类型", "状态", "金额", "阻断原因", "创建时间", "操作"]}>
          {list.data.data.map((item) => (
            <tr key={item.id}>
              <td className="mono">{item.orderNo}</td>
              <td className="small">{item.type}</td>
              <td>
                <StateBadge state={item.state} />
              </td>
              <td>{formatFen(item.amountFen)}</td>
              <td className="small">
                {item.blockers.length ? item.blockers.map((blocker) => <Badge key={blocker} tone="danger">{blocker}</Badge>) : "—"}
              </td>
              <td className="small muted">{formatDateTime(item.createdAt)}</td>
              <td className="adm-row-actions">
                {item.state === "BLOCKED" && (
                  <button type="button" className="adm-btn small" onClick={() => setEligibilityTarget(item)}>
                    资格核验
                  </button>
                )}
                {item.state !== "SUCCEEDED" && (
                  <button type="button" className="adm-btn small" onClick={() => setRetryTarget(item)}>
                    重试
                  </button>
                )}
              </td>
            </tr>
          ))}
        </DataTable>
      ))}
      {notice && <Notice onClose={() => setNotice(null)}>{notice}</Notice>}
      {eligibilityTarget && (
        <EligibilityModal
          settlement={eligibilityTarget}
          onClose={() => setEligibilityTarget(null)}
          onDone={(message) => {
            setEligibilityTarget(null);
            setNotice(message);
            list.reload();
          }}
        />
      )}
      {retryTarget && (
        <SettlementRetryModal
          settlement={retryTarget}
          onClose={() => setRetryTarget(null)}
          onDone={(message) => {
            setRetryTarget(null);
            setNotice(message);
            list.reload();
          }}
        />
      )}
    </>
  );
}

function EligibilityModal({ settlement, onClose, onDone }) {
  const [channelVerified, setChannelVerified] = useState(false);
  const [nameMatched, setNameMatched] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      const result = await api.adminConfirmEligibility(settlement.id, {
        channelVerified,
        nameMatched,
        note: note.trim(),
      });
      if (result.data.state === "PROCESSING") {
        onDone("资格核验通过：结算已进入处理中（等待渠道派遣），未虚构成功。");
      } else {
        onDone("核验未通过：结算仍处于阻断状态。");
      }
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={`收款人资格人工核验 · ${settlement.orderNo}`}
      subtitle="必须两项都确认通过才会解除阻断；核验记录写入案件与审计。"
      onClose={onClose}
    >
      <div className="adm-form">
        <label className="adm-check">
          <input type="checkbox" checked={channelVerified} onChange={(event) => setChannelVerified(event.target.checked)} />
          已在渠道后台核验收款人资格（channelVerified）
        </label>
        <label className="adm-check">
          <input type="checkbox" checked={nameMatched} onChange={(event) => setNameMatched(event.target.checked)} />
          收款人姓名与渠道记录一致（nameMatched）
        </label>
        <label>
          核验说明（≥5 字）
          <textarea className="adm-input" rows={3} value={note} onChange={(event) => setNote(event.target.value)} placeholder="例如：已对照渠道后台收款账户截图，姓名与身份证后四位核对一致。" />
        </label>
        <ErrorNote error={error} />
        <div className="adm-form-actions">
          <TwoStepButton
            label="提交核验"
            confirmLabel="确认提交？"
            disabled={busy || note.trim().length < 5 || (!channelVerified && !nameMatched)}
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

function SettlementRetryModal({ settlement, onClose, onDone }) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      const result = await api.adminRetrySettlement(settlement.id, { reason: reason.trim() });
      onDone(`已重新入队（queued=${result.data.queued}）。结算保持处理中，成功后由渠道回调确认。`);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setError(err);
      } else {
        setError(err);
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={`结算重试 · ${settlement.orderNo}`} subtitle="阻断未解决时重试会被拒绝（409），请先完成资格核验。" onClose={onClose}>
      <div className="adm-form">
        <label>
          重试理由（≥5 字）
          <textarea className="adm-input" rows={3} value={reason} onChange={(event) => setReason(event.target.value)} />
        </label>
        <ErrorNote error={error} />
        <div className="adm-form-actions">
          <TwoStepButton label="提交重试" confirmLabel="确认重试？" disabled={busy || reason.trim().length < 5} onConfirm={submit} />
          <button type="button" className="adm-btn ghost" onClick={onClose}>
            取消
          </button>
        </div>
      </div>
    </Modal>
  );
}

function ReconciliationPanel() {
  const list = useAsync(() => api.adminReconciliations({}), []);
  const [openId, setOpenId] = useState(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null);
  const [error, setError] = useState(null);
  const [businessDate, setBusinessDate] = useState(shanghaiToday());

  async function run() {
    setBusy(true);
    setError(null);
    try {
      const result = await api.adminRunReconciliation({ provider: "mock", businessDate });
      setNotice(`对账批次已执行：${result.data.reconciliation.state}（差异 ${result.data.reconciliation.openItems} 项待处理）`);
      list.reload();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="adm-searchbar">
        <span className="adm-inline">
          <span className="muted small">业务日</span>
          <input
            type="date"
            className="adm-input"
            value={businessDate}
            max={shanghaiToday()}
            onChange={(event) => setBusinessDate(event.target.value)}
          />
        </span>
        <span className="muted small">按 Asia/Shanghai 切分；可补跑历史业务日，版本递增不覆盖历史。</span>
        <TwoStepButton label="发起对账" confirmLabel="确认发起？" disabled={busy || !businessDate} onConfirm={run} />
        <RefreshButton onClick={list.reload} busy={list.loading} />
      </div>
      <ErrorNote error={error} onRetry={() => null} />
      <ErrorNote error={list.error} onRetry={list.reload} />
      {notice && <Notice onClose={() => setNotice(null)}>{notice}</Notice>}
      {list.loading && !list.data && <Loading />}
      {list.data && (list.data.data.length === 0 ? (
        <Empty>还没有对账批次，点击“发起对账”开始。</Empty>
      ) : (
        <DataTable head={["业务日", "渠道", "批次", "状态", "待处理差异", "完成时间", ""]}>
          {list.data.data.map((run) => (
            <tr key={run.id}>
              <td>{run.businessDate}</td>
              <td>{run.provider}</td>
              <td>v{run.runVersion}</td>
              <td>
                <StateBadge state={run.state} />
              </td>
              <td>
                {run.openItems > 0 ? <Badge tone="danger">{run.openItems}</Badge> : <Badge tone="ok">0</Badge>}
              </td>
              <td className="small muted">{formatDateTime(run.createdAt)}</td>
              <td>
                <button type="button" className="adm-btn small" onClick={() => setOpenId(run.id)}>
                  查看
                </button>
              </td>
            </tr>
          ))}
        </DataTable>
      ))}
      {openId && <ReconDetailModal id={openId} onClose={() => setOpenId(null)} onChanged={list.reload} />}
    </>
  );
}

function ReconDetailModal({ id, onClose, onChanged }) {
  const detail = useAsync(() => api.adminReconciliation(id), [id]);
  const [target, setTarget] = useState(null);
  const [resolutionCode, setResolutionCode] = useState("LOCAL_FOLLOWUP");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);

  const data = detail.data?.data;

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      await api.adminResolveReconItem(target.id, { resolutionCode, reason: reason.trim() });
      setTarget(null);
      setReason("");
      setNotice("差异项已处理并留痕。");
      detail.reload();
      onChanged();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title="对账详情" subtitle={data ? `${data.reconciliation.businessDate} · ${data.reconciliation.provider} · v${data.reconciliation.runVersion}` : undefined} onClose={onClose} wide>
      <ErrorNote error={detail.error} onRetry={detail.reload} />
      {detail.loading && !data && <Loading />}
      {data && (
        <>
          <div className="adm-facts inline">
            <div>
              <dt>状态</dt>
              <dd>
                <StateBadge state={data.reconciliation.state} />
              </dd>
            </div>
            <div>
              <dt>交易笔数</dt>
              <dd>{data.reconciliation.totals?.paymentCount ?? "—"} 支付 / {data.reconciliation.totals?.refundCount ?? "—"} 退款</dd>
            </div>
          </div>
          {data.items.length === 0 ? (
            <Empty>本批次没有差异项。</Empty>
          ) : (
            <DataTable head={["类型", "差异码", "本地金额", "渠道金额", "状态", "处理", ""]}>
              {data.items.map((item) => (
                <tr key={item.id}>
                  <td className="small">{item.entityType}</td>
                  <td className="small">{item.discrepancyCode}</td>
                  <td>{formatFen(item.expectedFen)}</td>
                  <td>{formatFen(item.actualFen)}</td>
                  <td>
                    <StateBadge state={item.state} />
                    {item.resolution && <span className="muted small"> {item.resolution}</span>}
                  </td>
                  <td className="small muted">{item.state === "OPEN" ? "待处理" : "已处理"}</td>
                  <td>
                    {item.state === "OPEN" && (
                      <button type="button" className="adm-btn small" onClick={() => setTarget(item)}>
                        处理
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </DataTable>
          )}
          <Notice onClose={() => setNotice(null)}>{notice}</Notice>
          {target && (
            <Modal title="处理差异项" subtitle="差异不会被自动忽略；请选择有记录的处理方式。" onClose={() => setTarget(null)}>
              <div className="adm-form">
                <label>
                  处理方式
                  <select className="adm-input" value={resolutionCode} onChange={(event) => setResolutionCode(event.target.value)}>
                    {RECON_RESOLUTIONS.map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  说明（≥5 字）
                  <textarea className="adm-input" rows={3} value={reason} onChange={(event) => setReason(event.target.value)} />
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
      )}
    </Modal>
  );
}
