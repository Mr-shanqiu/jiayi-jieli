import React, { useEffect, useMemo, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { api, ApiError } from "../api/client.js";
import { useAuth } from "../auth/AuthContext.jsx";
import { ArrowRight, CheckCircle, CircleNotch, ArrowLeft } from "@phosphor-icons/react";

/**
 * 登录页：手机号 + 验证码 + 成人声明 + 协议确认。
 * 首次登录需要昵称；同号码再次登录不需要。
 * 错误不透露手机号是否注册（服务端统一处理）。
 */
export function LoginPage() {
  const { user, login, refresh } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const returnTo = safeReturnTo(new URLSearchParams(location.search).get("from") ?? location.state?.from);
  const [step, setStep] = useState("phone");
  const [phone, setPhone] = useState("");
  const [challengeId, setChallengeId] = useState("");
  const [code, setCode] = useState("");
  const [nickname, setNickname] = useState("");
  const [needsNickname, setNeedsNickname] = useState(false);
  const [adult, setAdult] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const [countdown, setCountdown] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [fieldErrors, setFieldErrors] = useState({});

  useEffect(() => {
    if (user) navigate(returnTo, { replace: true });
  }, [user, navigate, returnTo]);

  useEffect(() => {
    if (countdown <= 0) return undefined;
    const timer = setTimeout(() => setCountdown((value) => value - 1), 1000);
    return () => clearTimeout(timer);
  }, [countdown]);

  const agreeText = useMemo(
    () => "我已阅读并同意《用户协议》和《隐私政策》，并确认已年满 18 周岁。",
    [],
  );

  async function sendCode(event) {
    event.preventDefault();
    setError(null);
    setFieldErrors({});
    setBusy(true);
    try {
      const result = await api.requestOtp(phone);
      setChallengeId(result.data.challengeId);
      setStep("code");
      setCountdown(60);
    } catch (err) {
      handleError(err);
    } finally {
      setBusy(false);
    }
  }

  async function verify(event) {
    event.preventDefault();
    setError(null);
    setFieldErrors({});
    setBusy(true);
    try {
      await login({
        challengeId,
        code,
        adultDeclared: adult,
        agreementVersions: { USER_AGREEMENT: "v1-draft", PRIVACY_POLICY: "v1-draft" },
        ...(nickname ? { nickname } : {}),
      });
      await refresh();
      navigate(returnTo, { replace: true });
    } catch (err) {
      // 首次登录缺少昵称时，服务端返回字段错误；切换出昵称输入。
      if (err instanceof ApiError && err.fieldErrors?.nickname) {
        setNeedsNickname(true);
        setError(null);
        setFieldErrors({ nickname: err.fieldErrors.nickname });
      } else {
        handleError(err);
      }
    } finally {
      setBusy(false);
    }
  }

  function handleError(err) {
    if (err instanceof ApiError) {
      setError(err.message);
      setFieldErrors(err.fieldErrors || {});
      if (err.code === "RATE_LIMITED" && err.retryAfterSeconds) setCountdown(err.retryAfterSeconds);
    } else {
      setError("出现未知错误，请稍后再试。");
    }
  }

  if (step === "phone") {
    return (
      <AuthShell title="欢迎回来" subtitle="用手机号登录，继续你的嫁衣接力。">
        <form className="auth-form" onSubmit={sendCode} noValidate>
          <label>
            手机号
            <input
              name="phone"
              type="tel"
              inputMode="numeric"
              autoComplete="tel"
              placeholder="请输入 11 位手机号"
              value={phone}
              onChange={(event) => setPhone(event.target.value)}
              aria-invalid={!!fieldErrors.phone}
              required
            />
            {fieldErrors.phone && <span className="field-error">{fieldErrors.phone}</span>}
          </label>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <button className="button primary full" disabled={busy}>
            {busy ? <CircleNotch className="spin" /> : "获取验证码"}
            {!busy && <ArrowRight />}
          </button>
          <p className="auth-note">未注册的手机号验证成功后会创建账号；不收集身份证照片。</p>
        </form>
      </AuthShell>
    );
  }

  return (
    <AuthShell title="输入验证码" subtitle={`验证码已发送至 ${maskPhone(phone)}，5 分钟内有效。`}>
      <form className="auth-form" onSubmit={verify} noValidate>
        <label>
          验证码
          <div className="code-row">
            <input
              name="code"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              placeholder="6 位数字"
              value={code}
              onChange={(event) => setCode(event.target.value.replace(/\D/g, ""))}
              aria-invalid={!!fieldErrors.code}
              required
            />
            <button
              type="button"
              className="text-link"
              disabled={countdown > 0 || busy}
              onClick={async () => {
                setBusy(true);
                try {
                  const result = await api.requestOtp(phone);
                  setChallengeId(result.data.challengeId);
                  setCountdown(60);
                } catch (err) {
                  handleError(err);
                } finally {
                  setBusy(false);
                }
              }}
            >
              {countdown > 0 ? `${countdown}s 后重发` : "重新发送"}
            </button>
          </div>
          {fieldErrors.code && <span className="field-error">{fieldErrors.code}</span>}
        </label>

        {needsNickname && (
          <label>
            昵称
            <input
              name="nickname"
              autoComplete="nickname"
              maxLength={30}
              placeholder="2–30 个字，例如：小满"
              value={nickname}
              onChange={(event) => setNickname(event.target.value)}
              aria-invalid={!!fieldErrors.nickname}
              required
            />
            {fieldErrors.nickname && <span className="field-error">{fieldErrors.nickname}</span>}
          </label>
        )}

        <label className="checkbox">
          <input type="checkbox" checked={adult && agreed} onChange={(event) => { setAdult(event.target.checked); setAgreed(event.target.checked); }} required />
          <span>{agreeText}</span>
        </label>
        {(fieldErrors.adultDeclared || fieldErrors.agreementVersions) && (
          <span className="field-error">{fieldErrors.adultDeclared || "请先同意协议并确认成年"}</span>
        )}

        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <button className="button primary full" disabled={busy || !adult || !agreed}>
          {busy ? <CircleNotch className="spin" /> : "验证并登录"}
          {!busy && <ArrowRight />}
        </button>
        <button type="button" className="text-link back-link" onClick={() => setStep("phone")}>
          <ArrowLeft size={16} /> 换一个手机号
        </button>
      </form>
    </AuthShell>
  );
}

function AuthShell({ title, subtitle, children }) {
  return (
    <main className="auth-page">
      <div className="auth-card">
        <Link to="/" className="auth-brand">
          嫁衣接力
        </Link>
        <h1>{title}</h1>
        <p className="auth-subtitle">{subtitle}</p>
        {children}
      </div>
      <p className="auth-footnote">一件嫁衣，不止一次幸福。</p>
    </main>
  );
}

function maskPhone(phone) {
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 7) return phone;
  return `${digits.slice(0, 3)} **** ${digits.slice(-4)}`;
}

/** 只允许站内相对路径，防止开放重定向（AC-016）。 */
export function safeReturnTo(value) {
  if (typeof value !== "string") return "/me";
  if (!value.startsWith("/") || value.startsWith("//")) return "/me";
  return value;
}
