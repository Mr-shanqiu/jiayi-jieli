import React, { useCallback, useEffect, useRef, useState } from "react";
import { ArrowClockwise, CircleNotch } from "@phosphor-icons/react";
import { ApiError } from "../../api/client.js";

/**
 * 运营工作台共享组件（T-13）。
 * 约定：所有错误都显示明文原因；敏感/危险动作使用两步确认，避免误触。
 */

export const RISK_LABELS = { HIGH: "高", MEDIUM: "中", LOW: "低" };
export const RISK_TONES = { HIGH: "danger", MEDIUM: "warn", LOW: "ok" };

export function formatDateTime(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatDate(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

export function formatFen(fen) {
  if (fen === null || fen === undefined) return "—";
  return `¥${(fen / 100).toFixed(2)}`;
}

export function Badge({ tone = "neutral", children }) {
  return <span className={`adm-badge tone-${tone}`}>{children}</span>;
}

export function RiskBadge({ risk }) {
  if (!risk) return null;
  return <Badge tone={RISK_TONES[risk] ?? "neutral"}>{RISK_LABELS[risk] ?? risk}</Badge>;
}

export function StateBadge({ state }) {
  const tone =
    state === "SUCCEEDED" || state === "MATCHED" || state === "RESOLVED" || state === "EXECUTED"
      ? "ok"
      : state === "FAILED" || state === "BLOCKED" || state === "DIFFERENCES" || state === "REJECTED"
        ? "danger"
        : state === "PENDING" || state === "PROCESSING" || state === "RUNNING" || state === "OPEN"
          ? "warn"
          : "neutral";
  return <Badge tone={tone}>{state}</Badge>;
}

export function Loading({ label = "读取中…" }) {
  return (
    <p className="adm-loading">
      <CircleNotch size={16} className="spin" /> {label}
    </p>
  );
}

export function ErrorNote({ error, onRetry }) {
  if (!error) return null;
  const message = error instanceof ApiError ? error.message : String(error?.message ?? error);
  return (
    <div className="adm-error">
      <span>{message}</span>
      {onRetry && (
        <button type="button" className="adm-link" onClick={onRetry}>
          重试
        </button>
      )}
    </div>
  );
}

export function Empty({ children = "暂无数据。" }) {
  return <p className="adm-empty">{children}</p>;
}

export function Notice({ tone = "ok", children, onClose }) {
  if (!children) return null;
  return (
    <div className={`adm-notice tone-${tone}`}>
      <span>{children}</span>
      {onClose && (
        <button type="button" className="adm-link" onClick={onClose}>
          关闭
        </button>
      )}
    </div>
  );
}

/** 两步确认按钮：第一次点击进入“确认”态，3 秒内再点才执行。 */
export function TwoStepButton({ label, confirmLabel = "确认执行？", onConfirm, disabled, tone = "", small }) {
  const [armed, setArmed] = useState(false);
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <button
      type="button"
      className={`adm-btn ${tone} ${small ? "small" : ""} ${armed ? "armed" : ""}`}
      disabled={disabled}
      onClick={() => {
        if (!armed) {
          setArmed(true);
          timer.current = setTimeout(() => setArmed(false), 3000);
          return;
        }
        clearTimeout(timer.current);
        setArmed(false);
        onConfirm();
      }}
    >
      {armed ? confirmLabel : label}
    </button>
  );
}

export function Tabs({ tabs, value, onChange }) {
  return (
    <div className="adm-tabs" role="tablist">
      {tabs.map((tab) => (
        <button
          key={tab.key}
          type="button"
          role="tab"
          aria-selected={value === tab.key}
          className={value === tab.key ? "active" : ""}
          onClick={() => onChange(tab.key)}
        >
          {tab.label}
          {tab.count !== undefined && <em>{tab.count}</em>}
        </button>
      ))}
    </div>
  );
}

export function Modal({ title, subtitle, onClose, children, wide }) {
  return (
    <>
      <div className="overlay" onClick={onClose} />
      <div className={`modal ${wide ? "wide" : ""}`} role="dialog" aria-label={title}>
        <div className="modal-header">
          <div>
            <h2>{title}</h2>
            {subtitle && <p>{subtitle}</p>}
          </div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="关闭">
            ✕
          </button>
        </div>
        {children}
      </div>
    </>
  );
}

/** 统一的异步加载 hook：fn 变化时重新加载，手动 reload 可用。 */
export function useAsync(fn, deps = []) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const counter = useRef(0);

  const reload = useCallback(async () => {
    const id = (counter.current += 1);
    setLoading(true);
    setError(null);
    try {
      const result = await fn();
      if (counter.current === id) setData(result);
    } catch (err) {
      if (counter.current === id) setError(err);
    } finally {
      if (counter.current === id) setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  useEffect(() => {
    reload();
  }, [reload]);

  return { data, error, loading, reload, setData };
}

export function RefreshButton({ onClick, busy }) {
  return (
    <button type="button" className="adm-btn small" onClick={onClick} disabled={busy}>
      <ArrowClockwise size={14} /> 刷新
    </button>
  );
}

/** 数据行小表格封装。 */
export function DataTable({ head, children }) {
  return (
    <div className="adm-table-wrap">
      <table className="adm-table">
        <thead>
          <tr>
            {head.map((cell) => (
              <th key={cell}>{cell}</th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}
