import React, { useEffect, useState } from "react";
import { api, ApiError } from "../api/client.js";
import { useAuth } from "../auth/AuthContext.jsx";
import { UserShell } from "./UserShell.jsx";
import { CircleNotch, ShieldCheck, Warning } from "@phosphor-icons/react";

/**
 * 账号与安全：会话列表、退出其他设备、换手机号（新旧双验证）、注销申请。
 * 敏感操作需要 15 分钟内的重新验证。
 */
export function SecurityPage() {
  const { recentAuth, setRecentAuth } = useAuth();
  const [sessions, setSessions] = useState([]);
  const [requests, setRequests] = useState([]);
  const [state, setState] = useState("loading");
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [reauth, setReauth] = useState({ open: false, challengeId: "", code: "", busy: false });
  const [phoneChange, setPhoneChange] = useState({
    open: false,
    oldChallengeId: "",
    oldCode: "",
    newPhone: "",
    newChallengeId: "",
    newCode: "",
    busy: false,
  });
  const [deleteForm, setDeleteForm] = useState({ open: false, reason: "", busy: false });
  const [blocking, setBlocking] = useState([]);

  async function load() {
    try {
      const [sessionResult, requestResult] = await Promise.all([api.sessions(), api.accountRequests()]);
      setSessions(sessionResult.data.items);
      setRequests(requestResult.data.items);
      setState("ready");
    } catch (err) {
      setError(err.message);
      setState("error");
    }
  }

  useEffect(() => {
    load();
  }, []);

  async function startReauth() {
    try {
      const result = await api.reauthOtp();
      setReauth({ open: true, challengeId: result.data.challengeId, code: "", busy: false });
      setNotice("验证码已发送到当前绑定手机号。");
    } catch (err) {
      setError(err.message);
    }
  }

  async function submitReauth(event) {
    event.preventDefault();
    setReauth((prev) => ({ ...prev, busy: true }));
    setError(null);
    try {
      await api.reauthenticate({ challengeId: reauth.challengeId, code: reauth.code });
      setReauth({ open: false, challengeId: "", code: "", busy: false });
      setRecentAuth(true);
      setNotice("已验证，15 分钟内可执行敏感操作。");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "验证失败");
      setReauth((prev) => ({ ...prev, busy: false }));
    }
  }

  async function revokeOther() {
    if (!recentAuth) return startReauth();
    try {
      const result = await api.revokeOtherSessions();
      setNotice(`已退出其他设备（${result.data.revoked} 个会话）。`);
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) setError("需要重新验证手机号后再操作。");
      else setError(err.message);
    }
  }

  async function sendOldCode() {
    try {
      const result = await api.phoneChangeOtp({ target: "OLD" });
      setPhoneChange((prev) => ({ ...prev, oldChallengeId: result.data.challengeId }));
      setNotice("旧号码验证码已发送。");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "发送失败");
    }
  }

  async function sendNewCode() {
    try {
      const result = await api.phoneChangeOtp({ target: "NEW", phone: phoneChange.newPhone });
      setPhoneChange((prev) => ({ ...prev, newChallengeId: result.data.challengeId }));
      setNotice("新号码验证码已发送。");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "发送失败");
    }
  }

  async function submitPhoneChange(event) {
    event.preventDefault();
    setPhoneChange((prev) => ({ ...prev, busy: true }));
    try {
      await api.changePhone({
        oldChallengeId: phoneChange.oldChallengeId,
        oldCode: phoneChange.oldCode,
        newChallengeId: phoneChange.newChallengeId,
        newCode: phoneChange.newCode,
      });
      setPhoneChange({ open: false, oldChallengeId: "", oldCode: "", newPhone: "", newChallengeId: "", newCode: "", busy: false });
      setNotice("手机号已更换，其他设备已退出登录。");
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "换号失败");
      setPhoneChange((prev) => ({ ...prev, busy: false }));
    }
  }

  async function submitDelete(event) {
    event.preventDefault();
    setDeleteForm((prev) => ({ ...prev, busy: true }));
    try {
      const result = await api.createAccountRequest({ type: "DELETE", reason: deleteForm.reason || "用户申请注销" });
      setBlocking(result.data.blockingItems ?? []);
      setDeleteForm({ open: false, reason: "", busy: false });
      setNotice("注销申请已提交。存在未完成事项时会先处理。");
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "提交失败");
      setDeleteForm((prev) => ({ ...prev, busy: false }));
    }
  }

  return (
    <UserShell title="账号与安全" subtitle="登录设备、手机号变更与注销申请。">
      {state === "loading" && <p className="muted">正在读取安全信息…</p>}
      {state === "error" && (
        <div className="state-block" role="alert">
          <p className="form-error">{error}</p>
          <button className="button secondary" onClick={load}>
            重试
          </button>
        </div>
      )}

      {notice && (
        <p className="form-success" role="status">
          <ShieldCheck size={18} /> {notice}
        </p>
      )}
      {error && state === "ready" && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}

      {state === "ready" && (
        <>
          <section className="me-section">
            <div className="section-heading compact">
              <h2>登录设备</h2>
              <span className={`badge ${recentAuth ? "ok" : ""}`}>{recentAuth ? "已验证" : "需要重新验证"}</span>
            </div>
            <ul className="session-list">
              {sessions.map((session) => (
                <li key={session.id}>
                  <div>
                    <p>
                      <strong>{session.deviceLabel}</strong>
                      {session.current && <span className="pill">当前设备</span>}
                    </p>
                    <p className="muted small">
                      最近使用 {new Date(session.lastSeenAt).toLocaleString("zh-CN")} · 登录于{" "}
                      {new Date(session.createdAt).toLocaleDateString("zh-CN")}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
            <div className="form-actions">
              <button className="button secondary" onClick={revokeOther}>
                退出其他设备
              </button>
              {!recentAuth && (
                <button className="text-link" onClick={startReauth}>
                  重新验证手机号
                </button>
              )}
            </div>
          </section>

          <section className="me-section">
            <div className="section-heading compact">
              <h2>更换手机号</h2>
            </div>
            <p className="muted small">需要同时验证旧号码和新号码；旧号失效请通过运营人工恢复。</p>
            {!phoneChange.open ? (
              <button
                className="button secondary"
                onClick={() => {
                  if (!recentAuth) return startReauth();
                  setPhoneChange((prev) => ({ ...prev, open: true }));
                }}
              >
                开始换号
              </button>
            ) : (
              <form className="form narrow" onSubmit={submitPhoneChange} noValidate>
                <fieldset>
                  <legend>旧号码验证</legend>
                  <div className="code-row">
                    <input
                      value={phoneChange.oldCode}
                      onChange={(e) => setPhoneChange((prev) => ({ ...prev, oldCode: e.target.value.replace(/\D/g, "").slice(0, 6) }))}
                      placeholder="旧号码验证码"
                      inputMode="numeric"
                      maxLength={6}
                    />
                    <button type="button" className="text-link" onClick={sendOldCode}>
                      发送验证码
                    </button>
                  </div>
                </fieldset>
                <fieldset>
                  <legend>新号码验证</legend>
                  <input
                    type="tel"
                    value={phoneChange.newPhone}
                    onChange={(e) => setPhoneChange((prev) => ({ ...prev, newPhone: e.target.value.replace(/\D/g, "").slice(0, 11) }))}
                    placeholder="新手机号"
                    inputMode="numeric"
                  />
                  <div className="code-row">
                    <input
                      value={phoneChange.newCode}
                      onChange={(e) => setPhoneChange((prev) => ({ ...prev, newCode: e.target.value.replace(/\D/g, "").slice(0, 6) }))}
                      placeholder="新号码验证码"
                      inputMode="numeric"
                      maxLength={6}
                    />
                    <button type="button" className="text-link" onClick={sendNewCode}>
                      发送验证码
                    </button>
                  </div>
                </fieldset>
                <button className="button primary" disabled={phoneChange.busy}>
                  {phoneChange.busy ? <CircleNotch className="spin" /> : null} 确认更换
                </button>
              </form>
            )}
          </section>

          <section className="me-section">
            <div className="section-heading compact">
              <h2>注销账号</h2>
            </div>
            <p className="muted small">
              注销前会检查未完成订单、退款与争议。必要的财务记录会按规则保留，不因注销删除历史履约事实。
            </p>
            {requests.length > 0 && (
              <ul className="request-list">
                {requests.map((request) => (
                  <li key={request.id}>
                    <span>{request.type === "DELETE" ? "注销申请" : "恢复申请"}</span>
                    <span className="pill">{request.state}</span>
                    {Array.isArray(request.blockingItems) && request.blockingItems.length > 0 && (
                      <span className="muted small">待处理：{request.blockingItems.join("；")}</span>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {!deleteForm.open ? (
              <button className="button secondary" onClick={() => setDeleteForm((prev) => ({ ...prev, open: true }))}>
                申请注销
              </button>
            ) : (
              <form className="form narrow" onSubmit={submitDelete}>
                <label>
                  注销原因
                  <textarea
                    rows={3}
                    value={deleteForm.reason}
                    onChange={(e) => setDeleteForm((prev) => ({ ...prev, reason: e.target.value }))}
                    maxLength={500}
                    placeholder="可以简单说明原因（选填）"
                  />
                </label>
                <div className="form-actions">
                  <button type="button" className="button secondary" onClick={() => setDeleteForm({ open: false, reason: "", busy: false })}>
                    取消
                  </button>
                  <button className="button danger" disabled={deleteForm.busy}>
                    {deleteForm.busy ? <CircleNotch className="spin" /> : null} 确认提交
                  </button>
                </div>
              </form>
            )}
            {blocking.length > 0 && (
              <p className="form-warn" role="alert">
                <Warning size={18} /> 存在未完成事项：{blocking.join("；")}。我们会先处理这些事项，再完成注销。
              </p>
            )}
          </section>
        </>
      )}

      {reauth.open && (
        <form className="form narrow" onSubmit={submitReauth} aria-label="重新验证手机号">
          <h2>重新验证手机号</h2>
          <label>
            验证码
            <input
              value={reauth.code}
              onChange={(e) => setReauth((prev) => ({ ...prev, code: e.target.value.replace(/\D/g, "").slice(0, 6) }))}
              inputMode="numeric"
              maxLength={6}
              required
            />
          </label>
          <div className="form-actions">
            <button type="button" className="button secondary" onClick={() => setReauth((prev) => ({ ...prev, open: false }))}>
              取消
            </button>
            <button className="button primary" disabled={reauth.busy}>
              {reauth.busy ? <CircleNotch className="spin" /> : null} 验证
            </button>
          </div>
        </form>
      )}
    </UserShell>
  );
}

export { useAuth };
