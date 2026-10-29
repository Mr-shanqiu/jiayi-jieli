import React, { useState } from "react";
import { api } from "../../api/client.js";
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

const POLICY_TYPES = [
  ["BORROW_RULES", "借用规则"],
  ["USER_AGREEMENT", "用户协议"],
  ["PRIVACY_POLICY", "隐私政策"],
];

/**
 * 配置中心：运营开关（暂停新申请）、配置版本发布（双人复核）、审批队列、用户限制与角色。
 * 敏感动作需要短信复检（15 分钟窗口）；角色变更必须由第二名管理员复核后生效。
 */
export function AdminConfigPage() {
  const { roles } = useAdmin();
  const isSuper = hasRole(roles, "SUPER_ADMIN");
  const isSupport = hasRole(roles, "SUPPORT");

  return (
    <section className="adm-page">
      <header className="adm-page-head">
        <div>
          <h1>配置与治理</h1>
          <p className="muted">规则发布与角色变更均为“发起 + 复核”双人流程；运营开关即时生效但全程留痕。</p>
        </div>
      </header>

      <OperationsSection isSuper={isSuper} />
      <PoliciesSection isSuper={isSuper} />
      {isSuper && <ApprovalsSection />}
      <UsersSection isSuper={isSuper} isSupport={isSupport} />
    </section>
  );
}

function OperationsSection({ isSuper }) {
  const state = useAsync(() => api.adminOperations(), []);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);

  const status = state.data?.data.status;
  const history = state.data?.data.history ?? [];

  async function toggle(pauseNewRequests) {
    setBusy(true);
    setError(null);
    try {
      await api.adminSetPause({ pauseNewRequests, reason: reason.trim() });
      setReason("");
      setNotice(pauseNewRequests ? "已暂停新申请受理，前台会显示原因。" : "已恢复新申请受理。");
      state.reload();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <article className="adm-section">
      <header>
        <h2>运营开关</h2>
        {status && (
          <Badge tone={status.pauseNewRequests ? "danger" : "ok"}>
            {status.pauseNewRequests ? "暂停新申请中" : "正常受理"}
          </Badge>
        )}
      </header>
      <ErrorNote error={state.error} onRetry={state.reload} />
      <ErrorNote error={error} />
      <Notice onClose={() => setNotice(null)}>{notice}</Notice>
      {state.loading && !state.data && <Loading />}
      {status && (
        <>
          <dl className="adm-facts inline">
            <div>
              <dt>当前版本</dt>
              <dd className="mono small">{status.version ?? "—"}</dd>
            </div>
            <div>
              <dt>生效时间</dt>
              <dd>{formatDateTime(status.effectiveAt ?? status.since)}</dd>
            </div>
            {status.reason && (
              <div>
                <dt>暂停原因</dt>
                <dd>{status.reason}</dd>
              </div>
            )}
          </dl>
          {isSuper ? (
            <div className="adm-inline">
              <input
                className="adm-input"
                placeholder="原因（≥5 字，会展示给用户）"
                value={reason}
                onChange={(event) => setReason(event.target.value)}
              />
              {status.pauseNewRequests ? (
                <TwoStepButton
                  label="恢复受理"
                  confirmLabel="确认恢复？"
                  disabled={busy || reason.trim().length < 5}
                  onConfirm={() => toggle(false)}
                />
              ) : (
                <TwoStepButton
                  label="暂停新申请"
                  confirmLabel="确认暂停？"
                  tone="danger"
                  disabled={busy || reason.trim().length < 5}
                  onConfirm={() => toggle(true)}
                />
              )}
            </div>
          ) : (
            <p className="muted small">开关只能由超级管理员操作。</p>
          )}
          <details className="adm-details">
            <summary>变更历史（{history.length}）</summary>
            <ul className="adm-mini-list">
              {history.map((row) => (
                <li key={row.version}>
                  <span className="mono small">{row.version}</span> {row.pauseNewRequests ? "暂停" : "恢复"} ·{" "}
                  {row.reason ?? "—"} · {formatDateTime(row.effectiveAt)}
                </li>
              ))}
            </ul>
          </details>
        </>
      )}
    </article>
  );
}

function PoliciesSection({ isSuper }) {
  const state = useAsync(() => api.adminPolicies({}), []);
  const [form, setForm] = useState({ type: "BORROW_RULES", version: "", documentText: "", reason: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);

  const versions = state.data?.data.versions ?? [];

  async function publish() {
    setBusy(true);
    setError(null);
    try {
      const payload = {
        type: form.type,
        version: form.version.trim(),
        reason: form.reason.trim(),
      };
      if (form.documentText.trim()) payload.documentText = form.documentText.trim();
      const result = await api.adminPublishPolicy(payload);
      setNotice(`已提交发布申请（${result.data.state}）。需另一名超级管理员在“复核队列”中批准后生效。`);
      setForm({ ...form, version: "", documentText: "", reason: "" });
      state.reload();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <article className="adm-section">
      <header>
        <h2>配置版本</h2>
        <span className="adm-count">{versions.length}</span>
      </header>
      <ErrorNote error={state.error} onRetry={state.reload} />
      {state.loading && !state.data && <Loading />}
      {versions.length > 0 && (
        <DataTable head={["类型", "版本", "生效时间", "正文摘要", ""]}>
          {versions.map((row) => (
            <tr key={row.id}>
              <td className="small">{row.type}</td>
              <td className="mono small">{row.version}</td>
              <td className="small muted">{formatDateTime(row.effectiveAt)}</td>
              <td className="small muted">{row.documentTextPreview ?? "—"}</td>
              <td>{row.hasDocumentText && <Badge tone="ok">含正文</Badge>}</td>
            </tr>
          ))}
        </DataTable>
      )}
      {isSuper && (
        <div className="adm-form">
          <h3>发布新版本（提交后进入复核）</h3>
          <div className="adm-form-row">
            <label>
              类型
              <select className="adm-input" value={form.type} onChange={(event) => setForm({ ...form, type: event.target.value })}>
                {POLICY_TYPES.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              版本号（字母数字，如 v2026-11）
              <input className="adm-input" value={form.version} onChange={(event) => setForm({ ...form, version: event.target.value })} />
            </label>
          </div>
          <label>
            正文（协议类必填，用户签署时会存快照）
            <textarea
              className="adm-input"
              rows={4}
              value={form.documentText}
              onChange={(event) => setForm({ ...form, documentText: event.target.value })}
            />
          </label>
          <label>
            发布原因（≥5 字）
            <input className="adm-input" value={form.reason} onChange={(event) => setForm({ ...form, reason: event.target.value })} />
          </label>
          <p className="muted small">公开页配置（PUBLIC_CONFIG）与运营开关（OPERATIONS）在各自的功能区维护或由系统产生，不在此发布。</p>
          <ErrorNote error={error} />
          <Notice onClose={() => setNotice(null)}>{notice}</Notice>
          <div className="adm-form-actions">
            <TwoStepButton
              label="提交发布申请"
              confirmLabel="确认提交（提交人不能自批）？"
              disabled={busy || !form.version.trim() || form.reason.trim().length < 5}
              onConfirm={publish}
            />
          </div>
        </div>
      )}
    </article>
  );
}

function ApprovalsSection() {
  const state = useAsync(() => api.adminApprovals({ state: "PENDING" }), []);
  const [target, setTarget] = useState(null);
  const [mode, setMode] = useState("approve");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      if (mode === "approve") {
        await api.adminApproveRequest(target.id);
        setNotice("已批准并执行。");
      } else {
        await api.adminRejectRequest(target.id, { reason: reason.trim() });
        setNotice("已驳回。");
      }
      setTarget(null);
      setReason("");
      state.reload();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  const items = state.data?.data ?? [];

  return (
    <article className="adm-section">
      <header>
        <h2>复核队列（双人复核）</h2>
        <span className={`adm-count ${items.length ? "hot" : ""}`}>{items.length}</span>
      </header>
      <ErrorNote error={state.error} onRetry={state.reload} />
      <Notice onClose={() => setNotice(null)}>{notice}</Notice>
      {state.loading && !state.data && <Loading />}
      {state.data && (items.length === 0 ? (
        <Empty>没有待复核的事项。</Empty>
      ) : (
        <DataTable head={["类型", "发起人", "说明", "状态", "过期时间", ""]}>
          {items.map((row) => (
            <tr key={row.id}>
              <td className="small">{row.actionType}</td>
              <td>{row.requestedBy.nickname}</td>
              <td className="small muted" style={{ maxWidth: 260 }}>
                {row.reason}
              </td>
              <td>
                <StateBadge state={row.state} />
              </td>
              <td className="small muted">{formatDateTime(row.expiresAt)}</td>
              <td className="adm-row-actions">
                <button
                  type="button"
                  className="adm-btn small"
                  onClick={() => {
                    setTarget(row);
                    setMode("approve");
                  }}
                >
                  批准
                </button>
                <button
                  type="button"
                  className="adm-btn small"
                  onClick={() => {
                    setTarget(row);
                    setMode("reject");
                  }}
                >
                  驳回
                </button>
              </td>
            </tr>
          ))}
        </DataTable>
      ))}
      {target && (
        <Modal
          title={mode === "approve" ? "批准复核" : "驳回复核"}
          subtitle={`${target.actionType} · 由 ${target.requestedBy.nickname} 发起`}
          onClose={() => setTarget(null)}
        >
          <div className="adm-form">
            <p className="muted small">
              复核内容：{JSON.stringify(target.payload).slice(0, 240)}
            </p>
            {mode === "reject" && (
              <label>
                驳回原因（≥5 字）
                <textarea className="adm-input" rows={2} value={reason} onChange={(event) => setReason(event.target.value)} />
              </label>
            )}
            <ErrorNote error={error} />
            <div className="adm-form-actions">
              <TwoStepButton
                label={mode === "approve" ? "确认批准并执行" : "确认驳回"}
                confirmLabel="再点一次确认"
                disabled={busy || (mode === "reject" && reason.trim().length < 5)}
                onConfirm={submit}
              />
              <button type="button" className="adm-btn ghost" onClick={() => setTarget(null)}>
                取消
              </button>
            </div>
          </div>
        </Modal>
      )}
    </article>
  );
}

function UsersSection({ isSuper, isSupport }) {
  const [keyword, setKeyword] = useState("");
  const [query, setQuery] = useState(null);
  const state = useAsync(() => (query ? api.adminUsers(query) : Promise.resolve({ data: [] })), [JSON.stringify(query)]);
  const [target, setTarget] = useState(null);
  const [action, setAction] = useState("restrict"); // restrict | lift | role
  const [reason, setReason] = useState("");
  const [expiresAt, setExpiresAt] = useState("");
  const [roleOp, setRoleOp] = useState({ op: "grant", role: "SUPPORT" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);

  function search(event) {
    event?.preventDefault();
    const trimmed = keyword.trim();
    if (!trimmed) return;
    setQuery(/^1\d{10}$/.test(trimmed) ? { phone: trimmed } : { q: trimmed });
  }

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      if (action === "restrict") {
        await api.adminRestrictUser(target.id, {
          reason: reason.trim(),
          expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
        });
        setNotice("已限制该用户的新业务。");
      } else if (action === "lift") {
        await api.adminLiftRestriction(target.id, { reason: reason.trim() });
        setNotice("已解除限制。");
      } else {
        const result = await api.adminRequestRoleChange(target.id, {
          op: roleOp.op,
          role: roleOp.role,
          reason: reason.trim(),
        });
        setNotice(`角色变更已提交复核（${result.data.state}）。需另一名超级管理员批准。`);
      }
      setTarget(null);
      setReason("");
      setExpiresAt("");
      state.reload();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <article className="adm-section">
      <header>
        <h2>用户管理（限制 / 角色）</h2>
      </header>
      <form className="adm-searchbar" onSubmit={search}>
        <input
          className="adm-input"
          placeholder="手机号精确查询（写审计）或昵称"
          value={keyword}
          onChange={(event) => setKeyword(event.target.value)}
        />
        <button type="submit" className="adm-btn primary">
          查询
        </button>
      </form>
      <ErrorNote error={state.error} onRetry={state.reload} />
      <Notice onClose={() => setNotice(null)}>{notice}</Notice>
      {query && state.data && (state.data.data.length === 0 ? (
        <Empty>没有找到用户。</Empty>
      ) : (
        <DataTable head={["昵称", "手机号", "状态", "角色", "限制", "操作"]}>
          {state.data.data.map((user) => (
            <tr key={user.id}>
              <td>{user.nickname}</td>
              <td className="mono small">{user.phoneMasked}</td>
              <td>
                <StateBadge state={user.status} />
              </td>
              <td className="small">{user.roles.join(" / ") || "—"}</td>
              <td className="small muted">
                {user.restriction ? `${user.restriction.reason}（至 ${user.restriction.expiresAt ? formatDateTime(user.restriction.expiresAt) : "手动解除"}）` : "—"}
              </td>
              <td className="adm-row-actions">
                {isSupport && !user.restriction && (
                  <button
                    type="button"
                    className="adm-btn small"
                    onClick={() => {
                      setTarget(user);
                      setAction("restrict");
                    }}
                  >
                    限制
                  </button>
                )}
                {isSupport && user.restriction && (
                  <button
                    type="button"
                    className="adm-btn small"
                    onClick={() => {
                      setTarget(user);
                      setAction("lift");
                    }}
                  >
                    解除限制
                  </button>
                )}
                {isSuper && (
                  <button
                    type="button"
                    className="adm-btn small"
                    onClick={() => {
                      setTarget(user);
                      setAction("role");
                    }}
                  >
                    角色变更
                  </button>
                )}
              </td>
            </tr>
          ))}
        </DataTable>
      ))}
      {target && (
        <Modal
          title={action === "restrict" ? `限制新业务 · ${target.nickname}` : action === "lift" ? `解除限制 · ${target.nickname}` : `角色变更 · ${target.nickname}`}
          onClose={() => setTarget(null)}
        >
          <div className="adm-form">
            {action === "restrict" && (
              <>
                <p className="muted small">限制只阻断“新的借用/发布申请”；存量履约、退款与申诉不受影响。</p>
                <label>
                  限制到期时间（留空 = 手动解除）
                  <input type="datetime-local" className="adm-input" value={expiresAt} onChange={(event) => setExpiresAt(event.target.value)} />
                </label>
              </>
            )}
            {action === "role" && (
              <div className="adm-form-row">
                <label>
                  操作
                  <select className="adm-input" value={roleOp.op} onChange={(event) => setRoleOp({ ...roleOp, op: event.target.value })}>
                    <option value="grant">授予</option>
                    <option value="revoke">撤销</option>
                  </select>
                </label>
                <label>
                  角色
                  <select className="adm-input" value={roleOp.role} onChange={(event) => setRoleOp({ ...roleOp, role: event.target.value })}>
                    <option value="REVIEWER">REVIEWER 礼服审核</option>
                    <option value="SUPPORT">SUPPORT 客服</option>
                    <option value="FINANCE">FINANCE 财务</option>
                    <option value="SUPER_ADMIN">SUPER_ADMIN 超级管理员</option>
                  </select>
                </label>
              </div>
            )}
            <label>
              说明（≥5 字，写入审计/复核）
              <textarea className="adm-input" rows={3} value={reason} onChange={(event) => setReason(event.target.value)} />
            </label>
            <ErrorNote error={error} />
            <div className="adm-form-actions">
              <TwoStepButton
                label="提交"
                confirmLabel="确认提交？"
                disabled={busy || reason.trim().length < 5}
                onConfirm={submit}
              />
              <button type="button" className="adm-btn ghost" onClick={() => setTarget(null)}>
                取消
              </button>
            </div>
          </div>
        </Modal>
      )}
    </article>
  );
}
