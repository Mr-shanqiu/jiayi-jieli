import React, { useState } from "react";
import { Copy, ShieldCheck, ShieldWarning } from "@phosphor-icons/react";
import { api, ApiError } from "../../api/client.js";
import { useAdmin } from "./AdminLayout.jsx";
import { Badge, ErrorNote, Loading, Notice, TwoStepButton, useAsync } from "./shared.jsx";

/**
 * 第二因素管理：绑定（含换绑保护）、激活、验证（30 分钟 assurance）、一次性恢复码。
 * 敏感操作需要先做一次短信复检；页面在服务端要求复检时会自动引导。
 */
export function AdminMfaPage() {
  const { reloadShell } = useAdmin();
  const status = useAsync(() => api.adminMfaStatus(), []);
  const [enrollData, setEnrollData] = useState(null); // { secret, otpauthUrl }
  const [confirmCode, setConfirmCode] = useState("");
  const [verifyCode, setVerifyCode] = useState("");
  const [resetCode, setResetCode] = useState("");
  const [recoveryCodes, setRecoveryCodes] = useState(null);
  const [reauthChallenge, setReauthChallenge] = useState(null); // { challengeId }
  const [reauthCode, setReauthCode] = useState("");
  const [pendingAction, setPendingAction] = useState(null); // fn to retry after reauth
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [copied, setCopied] = useState("");

  const mfa = status.data?.data ?? null;

  function withReauthHandling(action) {
    return async () => {
      setBusy(true);
      setError(null);
      setNotice(null);
      try {
        await action();
      } catch (err) {
        if (err instanceof ApiError && err.status === 403 && err.fieldErrors?.reauth) {
          setPendingAction(() => action);
          try {
            const otp = await api.reauthOtp();
            setReauthChallenge({ challengeId: otp.data.challengeId });
            setNotice("此操作需要短信复检：验证码已发送到你的注册手机号。");
          } catch (otpErr) {
            setError(otpErr);
          }
        } else {
          setError(err);
        }
      } finally {
        setBusy(false);
      }
    };
  }

  const startEnroll = withReauthHandling(async () => {
    const result = await api.adminMfaEnroll({});
    setEnrollData(result.data);
    setRecoveryCodes(null);
    setNotice("已生成新的验证器密钥。请先在你的验证器 App 中录入，再输入当前动态码完成激活。");
    status.reload();
  });

  const rebind = withReauthHandling(async () => {
    const result = await api.adminMfaEnroll({ resetCode: resetCode.trim() });
    setEnrollData(result.data);
    setResetCode("");
    setRecoveryCodes(null);
    setNotice("已通过当前验证器口令完成换绑校验。请用新密钥重新激活。");
    status.reload();
  });

  async function confirmEnroll() {
    setBusy(true);
    setError(null);
    try {
      const result = await api.adminMfaConfirm(confirmCode.trim());
      setRecoveryCodes(result.data.recoveryCodes);
      setConfirmCode("");
      setEnrollData(null);
      setNotice("第二因素已激活。恢复码只显示这一次，请立即离线保存。");
      status.reload();
      reloadShell();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  async function verify() {
    setBusy(true);
    setError(null);
    try {
      const result = await api.adminMfaVerify(verifyCode.trim());
      setVerifyCode("");
      setNotice(
        `验证成功（${result.data.method === "RECOVERY" ? "恢复码" : "验证器"}）。有效期至 ${new Date(result.data.assuredUntil).toLocaleTimeString("zh-CN")}。`,
      );
      status.reload();
      reloadShell();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  async function submitReauth() {
    setBusy(true);
    setError(null);
    try {
      await api.reauthenticate({ challengeId: reauthChallenge.challengeId, code: reauthCode.trim() });
      setReauthCode("");
      setReauthChallenge(null);
      const action = pendingAction;
      setPendingAction(null);
      setNotice("短信复检完成。");
      if (action) await action();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  async function copy(text, tag) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(tag);
      setTimeout(() => setCopied(""), 2000);
    } catch {
      setCopied("");
    }
  }

  return (
    <section className="adm-page">
      <header className="adm-page-head">
        <h1>第二因素安全</h1>
        <p className="muted">运营后台要求验证器（TOTP）双步验证；验证会覆盖后续 30 分钟的敏感操作窗口。</p>
      </header>

      <ErrorNote error={error} />
      <Notice>{notice}</Notice>

      {status.loading && <Loading />}
      {mfa && (
        <div className="adm-cards">
          <article className="adm-card">
            <h2>
              <ShieldCheck size={18} /> 绑定状态
            </h2>
            {mfa.bound ? (
              <dl className="adm-facts">
                <div>
                  <dt>状态</dt>
                  <dd>
                    <Badge tone="ok">已激活</Badge>
                  </dd>
                </div>
                <div>
                  <dt>激活时间</dt>
                  <dd>{mfa.verifiedAt ? new Date(mfa.verifiedAt).toLocaleString("zh-CN") : "—"}</dd>
                </div>
                <div>
                  <dt>剩余恢复码</dt>
                  <dd>{mfa.recoveryCodesLeft} 个</dd>
                </div>
                <div>
                  <dt>本会话验证</dt>
                  <dd>
                    {mfa.assuredUntil && new Date(mfa.assuredUntil) > new Date() ? (
                      <Badge tone="ok">有效至 {new Date(mfa.assuredUntil).toLocaleTimeString("zh-CN")}</Badge>
                    ) : (
                      <Badge tone="warn">需要验证</Badge>
                    )}
                  </dd>
                </div>
              </dl>
            ) : (
              <p className="muted">尚未绑定。绑定后需要在验证器中录入密钥并输入动态码激活。</p>
            )}
            {!mfa.bound && !enrollData && (
              <button type="button" className="adm-btn primary" onClick={startEnroll} disabled={busy}>
                开始绑定
              </button>
            )}
          </article>

          <article className="adm-card">
            <h2>
              <ShieldWarning size={18} /> {mfa.bound ? "验证（解锁后台）" : "激活"}
            </h2>
            {mfa.bound && (
              <>
                <p className="muted">输入验证器当前 6 位动态码，或使用一枚一次性恢复码。</p>
                <div className="adm-inline">
                  <input
                    className="adm-input code"
                    inputMode="text"
                    autoComplete="one-time-code"
                    placeholder="6 位动态码 / XXXX-XXXX"
                    value={verifyCode}
                    onChange={(event) => setVerifyCode(event.target.value)}
                  />
                  <button type="button" className="adm-btn primary" onClick={verify} disabled={busy || verifyCode.trim().length < 6}>
                    验证
                  </button>
                </div>
                <details className="adm-details">
                  <summary>验证器丢失或换设备？换绑验证器</summary>
                  <p className="muted small">出于安全考虑，换绑需要输入当前验证器的动态码；换绑后必须重新激活，恢复码会重新生成。</p>
                  <div className="adm-inline">
                    <input
                      className="adm-input code"
                      placeholder="当前验证器动态码"
                      value={resetCode}
                      onChange={(event) => setResetCode(event.target.value)}
                    />
                    <TwoStepButton label="换绑" confirmLabel="确认换绑？" onConfirm={rebind} disabled={busy || resetCode.trim().length < 6} />
                  </div>
                </details>
              </>
            )}
            {!mfa.bound && enrollData && (
              <>
                <p className="muted">
                  在验证器 App（如 1Password、Google Authenticator）中选择“手动输入密钥”，粘贴以下密钥：
                </p>
                <div className="adm-secret">
                  <code>{enrollData.secret}</code>
                  <button type="button" className="adm-link" onClick={() => copy(enrollData.secret, "secret")}>
                    <Copy size={13} /> {copied === "secret" ? "已复制" : "复制密钥"}
                  </button>
                </div>
                <p className="muted small">
                  也可以复制 otpauth 链接后在支持该协议的 App 中打开：
                  <button type="button" className="adm-link" onClick={() => copy(enrollData.otpauthUrl, "otpauth")}>
                    {copied === "otpauth" ? "已复制" : "复制链接"}
                  </button>
                </p>
                <div className="adm-inline">
                  <input
                    className="adm-input code"
                    placeholder="输入验证器显示的 6 位动态码"
                    value={confirmCode}
                    onChange={(event) => setConfirmCode(event.target.value)}
                  />
                  <button
                    type="button"
                    className="adm-btn primary"
                    onClick={confirmEnroll}
                    disabled={busy || confirmCode.trim().length < 6}
                  >
                    激活
                  </button>
                </div>
              </>
            )}
          </article>

          {recoveryCodes && (
            <article className="adm-card wide">
              <h2>一次性恢复码（只显示这一次）</h2>
              <p className="muted small">每枚恢复码只能使用一次；请离线保存（打印或密码管理器），不要截图外发。</p>
              <div className="adm-recovery">
                {recoveryCodes.map((code) => (
                  <code key={code}>{code}</code>
                ))}
              </div>
              <button
                type="button"
                className="adm-btn"
                onClick={() => copy(recoveryCodes.join("\n"), "recovery")}
              >
                <Copy size={14} /> {copied === "recovery" ? "已复制全部" : "复制全部恢复码"}
              </button>
              <button type="button" className="adm-btn ghost" onClick={() => setRecoveryCodes(null)}>
                我已保存，收起
              </button>
            </article>
          )}

          {reauthChallenge && (
            <article className="adm-card wide">
              <h2>短信复检</h2>
              <p className="muted small">验证码已发送到你的注册手机号，用于确认本人操作。</p>
              <div className="adm-inline">
                <input
                  className="adm-input code"
                  placeholder="短信验证码"
                  value={reauthCode}
                  onChange={(event) => setReauthCode(event.target.value)}
                />
                <button type="button" className="adm-btn primary" onClick={submitReauth} disabled={busy || reauthCode.trim().length < 4}>
                  确认
                </button>
              </div>
            </article>
          )}
        </div>
      )}
    </section>
  );
}
