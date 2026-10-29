import React from "react";
import { Link } from "react-router-dom";
import { api } from "../../api/client.js";
import { useAdmin } from "./AdminLayout.jsx";
import { Empty, ErrorNote, Loading, RefreshButton, RiskBadge, formatDateTime, useAsync } from "./shared.jsx";

/**
 * 待办台：按角色聚合的全站风险与待处理队列。
 * 每节按风险（高→低）与截止时间排序，由服务端完成；这里只负责展示与跳转。
 */
export function AdminDashboardPage() {
  const { roles, assuredUntil } = useAdmin();
  const { data, error, loading, reload } = useAsync(() => api.adminDashboard(), []);

  const dashboard = data?.data;

  return (
    <section className="adm-page">
      <header className="adm-page-head">
        <div>
          <h1>今日待办</h1>
          <p className="muted">
            {dashboard ? `生成于 ${formatDateTime(dashboard.generatedAt)}` : "正在汇总各队列…"} · 角色 {roles.join(" / ") || "—"}
          </p>
        </div>
        <RefreshButton onClick={reload} busy={loading} />
      </header>

      <ErrorNote error={error} onRetry={reload} />
      {loading && !dashboard && <Loading />}

      {dashboard && (
        <div className="adm-sections">
          {dashboard.sections.map((section) => (
            <article key={section.key} className="adm-section">
              <header>
                <h2>{section.label}</h2>
                <span className={`adm-count ${section.count > 0 ? "hot" : ""}`}>{section.count}</span>
              </header>
              {section.items.length === 0 ? (
                <Empty>这一队列已经清空 🎉</Empty>
              ) : (
                <ul className="adm-todo-list">
                  {section.items.map((item) => (
                    <li key={item.key} className={`risk-${item.risk?.toLowerCase() ?? "low"}`}>
                      <Link to={item.href} className="adm-todo-main">
                        <div className="adm-todo-title">
                          <RiskBadge risk={item.risk} />
                          <strong>{item.title}</strong>
                        </div>
                        {item.detail && <p className="muted small">{item.detail}</p>}
                      </Link>
                      <span className="adm-todo-due muted small">{item.dueAt ? `截止 ${formatDateTime(item.dueAt)}` : ""}</span>
                    </li>
                  ))}
                </ul>
              )}
            </article>
          ))}
        </div>
      )}

      {assuredUntil && new Date(assuredUntil) <= new Date() && (
        <p className="adm-error">第二因素验证已过期，部分操作会被拒绝。请到“安全”页重新验证。</p>
      )}
    </section>
  );
}
