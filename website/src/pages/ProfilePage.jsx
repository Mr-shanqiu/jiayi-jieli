import React, { useEffect, useState } from "react";
import { api, ApiError } from "../api/client.js";
import { useAuth } from "../auth/AuthContext.jsx";
import { UserShell } from "./UserShell.jsx";
import { CircleNotch, CheckCircle, FloppyDisk } from "@phosphor-icons/react";

/** 个人资料：昵称与城市；并发修改使用 expectedVersion。 */
export function ProfilePage() {
  const { setUser } = useAuth();
  const [profile, setProfile] = useState(null);
  const [nickname, setNickname] = useState("");
  const [cityCode, setCityCode] = useState("");
  const [state, setState] = useState("loading");
  const [error, setError] = useState(null);
  const [fieldErrors, setFieldErrors] = useState({});

  useEffect(() => {
    api
      .me()
      .then((result) => {
        setProfile(result.data.user);
        setNickname(result.data.user.nickname);
        setCityCode(result.data.user.cityCode ?? "");
        setState("ready");
      })
      .catch((err) => {
        setError(err.message);
        setState("error");
      });
  }, []);

  async function save(event) {
    event.preventDefault();
    setState("saving");
    setError(null);
    setFieldErrors({});
    try {
      const payload = { expectedVersion: profile.version, nickname };
      if (cityCode) payload.cityCode = cityCode;
      const result = await api.updateProfile(payload);
      setProfile(result.data);
      setUser(result.data);
      setState("ready");
      setFieldErrors({});
      setError(null);
      setSaved(true);
      setTimeout(() => setSaved(false), 2500);
    } catch (err) {
      if (err instanceof ApiError) {
        setFieldErrors(err.fieldErrors || {});
        setError(err.code === "VERSION_CONFLICT" ? "资料已在其他设备修改，请刷新后重试。" : err.message);
      } else {
        setError("保存失败，请稍后再试。");
      }
      setState("ready");
    }
  }

  const [saved, setSaved] = useState(false);

  if (state === "loading") {
    return (
      <UserShell title="个人资料">
        <p className="muted">正在读取资料…</p>
      </UserShell>
    );
  }
  if (state === "error") {
    return (
      <UserShell title="个人资料">
        <p className="form-error" role="alert">
          {error}
        </p>
      </UserShell>
    );
  }

  return (
    <UserShell title="个人资料" subtitle="昵称会展示在礼服与订单页面；手机号不会公开。">
      <form className="form narrow" onSubmit={save} noValidate>
        <label>
          昵称
          <input value={nickname} onChange={(event) => setNickname(event.target.value)} maxLength={30} required />
          {fieldErrors.nickname && <span className="field-error">{fieldErrors.nickname}</span>}
        </label>
        <label>
          所在城市编码（选填）
          <input
            value={cityCode}
            onChange={(event) => setCityCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
            inputMode="numeric"
            placeholder="6 位行政区划编码，例如 330100"
          />
          {fieldErrors.cityCode && <span className="field-error">{fieldErrors.cityCode}</span>}
        </label>
        <dl className="facts">
          <div>
            <dt>手机号</dt>
            <dd>{profile.phoneMasked}</dd>
          </div>
          <div>
            <dt>账号状态</dt>
            <dd>{statusLabel(profile.status)}</dd>
          </div>
          <div>
            <dt>加入时间</dt>
            <dd>{new Date(profile.createdAt).toLocaleDateString("zh-CN")}</dd>
          </div>
        </dl>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        {saved && (
          <p className="form-success" role="status">
            <CheckCircle size={18} /> 已保存
          </p>
        )}
        <button className="button primary" disabled={state === "saving"}>
          {state === "saving" ? <CircleNotch className="spin" /> : <FloppyDisk size={18} />} 保存资料
        </button>
      </form>
    </UserShell>
  );
}

function statusLabel(status) {
  return (
    {
      ACTIVE: "正常",
      RESTRICTED: "受限（仍可处理已有订单）",
      DELETION_PENDING: "注销处理中",
      ANONYMIZED: "已注销",
    }[status] ?? status
  );
}
