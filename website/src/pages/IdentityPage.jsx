import React, { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { ArrowLeft, CheckCircle, CircleNotch, WarningCircle } from "@phosphor-icons/react";
import { api, ApiError } from "../api/client.js";
import { UserShell } from "./UserShell.jsx";

/**
 * 出借人实名登记（PRD PG-10 / D-15）。
 *
 * 约定（不要放宽）：
 * - 这里只做「登记 + 人工核验」，页面上不写"已完成官方实名认证"这类做不到的承诺。
 * - 提交后进入待核验；核验通过才能发布礼服与上传礼服照片（服务端同样强制）。
 * - 证件号只提交给服务端加密保存，前端不回显完整号码，只显示脱敏结果。
 */
const COPY = {
  NONE: {
    title: "先完成实名登记",
    lead: "发布嫁衣需要先登记出借人身份，这是我们对你和借用者双方的保障。",
  },
  PENDING: {
    title: "实名信息正在核验",
    lead: "我们会在 1 个工作日内完成核验。通过后就可以发布礼服了。",
  },
  VERIFIED: {
    title: "实名登记已通过",
    lead: "你可以发布嫁衣了。已通过的实名信息不能自行修改，如需变更请联系客服。",
  },
  REJECTED: {
    title: "实名登记未通过",
    lead: "请按下面的原因核对后重新提交。",
  },
};

export function IdentityPage() {
  const navigate = useNavigate();
  const [identity, setIdentity] = useState(null);
  const [state, setState] = useState("loading");
  const [loadError, setLoadError] = useState(null);

  const [legalName, setLegalName] = useState("");
  const [idNumber, setIdNumber] = useState("");
  const [agreed, setAgreed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [fieldErrors, setFieldErrors] = useState({});

  useEffect(() => {
    let active = true;
    api
      .identity()
      .then((result) => {
        if (!active) return;
        setIdentity(result.data);
        setState("ready");
      })
      .catch((err) => {
        if (!active) return;
        setLoadError(err instanceof ApiError ? err.message : "没能读取实名状态，请稍后重试。");
        setState("error");
      });
    return () => {
      active = false;
    };
  }, []);

  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    setFieldErrors({});
    try {
      const result = await api.submitIdentity({ legalName: legalName.trim(), idNumber: idNumber.trim() });
      setIdentity(result.data);
      setLegalName("");
      setIdNumber("");
      setAgreed(false);
    } catch (err) {
      if (err instanceof ApiError) {
        setFieldErrors(err.fieldErrors ?? {});
        setError(err.message);
      } else {
        setError("提交失败，请检查网络后重试。");
      }
    } finally {
      setBusy(false);
    }
  }

  if (state === "loading") {
    return (
      <UserShell title="实名登记">
        <p className="muted">正在读取实名状态…</p>
      </UserShell>
    );
  }

  if (state === "error") {
    return (
      <UserShell title="实名登记">
        <div className="state-block" role="alert">
          <p className="muted">{loadError}</p>
          <button className="button secondary" onClick={() => window.location.reload()}>
            重新加载
          </button>
        </div>
      </UserShell>
    );
  }

  const copy = COPY[identity.state];
  const canSubmit = legalName.trim().length >= 2 && /^\d{17}[\dXx]$/.test(idNumber.trim()) && agreed;

  return (
    <UserShell title="实名登记" subtitle="仅用于出借礼服前的身份登记，不会公开展示。">
      <div className="identity-card">
        <div className={`identity-status identity-status--${identity.state.toLowerCase()}`}>
          {identity.state === "VERIFIED" ? <CheckCircle size={22} weight="light" /> : null}
          {identity.state === "PENDING" ? <CircleNotch size={22} className="spin" /> : null}
          {identity.state === "REJECTED" ? <WarningCircle size={22} /> : null}
          <div>
            <h2>{copy.title}</h2>
            <p>{copy.lead}</p>
          </div>
        </div>

        {identity.state !== "NONE" && (
          <dl className="identity-facts">
            <div>
              <dt>姓名</dt>
              <dd>{identity.nameMasked ?? "—"}</dd>
            </div>
            <div>
              <dt>证件号</dt>
              <dd>{identity.idNumberMasked ?? "—"}</dd>
            </div>
            <div>
              <dt>提交时间</dt>
              <dd>{identity.submittedAt ? new Date(identity.submittedAt).toLocaleString("zh-CN") : "—"}</dd>
            </div>
            {identity.reviewReason && (
              <div>
                <dt>核验说明</dt>
                <dd>{identity.reviewReason}</dd>
              </div>
            )}
          </dl>
        )}

        {identity.state === "VERIFIED" && (
          <div className="form-actions">
            <Link className="button primary" to="/lend/new">
              开始发布嫁衣
            </Link>
            <Link className="button secondary" to="/me/lending">
              回到我的出借
            </Link>
          </div>
        )}

        {identity.state === "PENDING" && (
          <div className="form-actions">
            <Link className="button secondary" to="/me/lending">
              回到我的出借
            </Link>
          </div>
        )}

        {(identity.state === "NONE" || identity.state === "REJECTED") && (
          <form className="form identity-form" onSubmit={submit} noValidate>
            <label>
              真实姓名
              <input
                value={legalName}
                maxLength={30}
                autoComplete="name"
                placeholder="与身份证一致"
                onChange={(event) => setLegalName(event.target.value)}
                aria-invalid={!!fieldErrors.legalName}
              />
              {fieldErrors.legalName && <span className="field-error">{fieldErrors.legalName}</span>}
            </label>

            <label>
              身份证号（18 位）
              <input
                value={idNumber}
                maxLength={18}
                inputMode="numeric"
                autoComplete="off"
                placeholder="登记后只显示前 4 位与后 4 位"
                onChange={(event) => setIdNumber(event.target.value)}
                aria-invalid={!!fieldErrors.idNumber}
              />
              {fieldErrors.idNumber && <span className="field-error">{fieldErrors.idNumber}</span>}
            </label>

            <p className="muted small">
              证件信息加密保存，仅用于身份核验与纠纷处理，不会出现在礼服详情页，也不会提供给借用者。
            </p>

            <label className="checkbox">
              <input type="checkbox" checked={agreed} onChange={(event) => setAgreed(event.target.checked)} />
              我确认填写的是本人真实信息，并同意平台在核验目的下保存这些信息。
            </label>

            {error && (
              <p className="form-error" role="alert">
                <WarningCircle size={14} /> {error}
              </p>
            )}

            <div className="form-actions">
              <button type="submit" className="button primary" disabled={!canSubmit || busy}>
                {busy ? <CircleNotch size={14} className="spin" /> : null}
                {busy ? "正在提交…" : "提交实名信息"}
              </button>
              <Link className="button secondary" to="/me">
                <ArrowLeft size={14} /> 稍后再说
              </Link>
            </div>
          </form>
        )}
      </div>
    </UserShell>
  );
}
