import React, { useState } from "react";
import { api } from "../../api/client.js";
import { Badge, DataTable, Empty, ErrorNote, Loading, RefreshButton, formatDateTime, useAsync } from "./shared.jsx";

/**
 * 审计查询：所有敏感读取（手机号/联系方式）与后台写操作都可在此按条件追溯。
 * 审计日志只读，不提供任何修改或删除入口。
 */
export function AdminAuditPage() {
  const [filters, setFilters] = useState({ action: "", resourceType: "", sensitiveOnly: false, limit: 50 });
  const [query, setQuery] = useState({});
  const list = useAsync(() => api.adminAudit(query), [JSON.stringify(query)]);

  function apply(event) {
    event?.preventDefault();
    const next = { limit: filters.limit };
    if (filters.action.trim()) next.action = filters.action.trim();
    if (filters.resourceType.trim()) next.resourceType = filters.resourceType.trim();
    if (filters.sensitiveOnly) next.sensitiveOnly = "1";
    setQuery(next);
  }

  return (
    <section className="adm-page">
      <header className="adm-page-head">
        <div>
          <h1>审计日志</h1>
          <p className="muted">敏感访问（如联系方式核验）与所有后台动作都会记录操作者、对象、理由与请求号。</p>
        </div>
        <RefreshButton onClick={list.reload} busy={list.loading} />
      </header>

      <form className="adm-searchbar" onSubmit={apply}>
        <input
          className="adm-input"
          placeholder="动作（如 ADMIN_CONTACT_REVEALED）"
          value={filters.action}
          onChange={(event) => setFilters({ ...filters, action: event.target.value })}
        />
        <input
          className="adm-input"
          placeholder="资源类型（order / user / refund…）"
          value={filters.resourceType}
          onChange={(event) => setFilters({ ...filters, resourceType: event.target.value })}
        />
        <label className="adm-check inline">
          <input
            type="checkbox"
            checked={filters.sensitiveOnly}
            onChange={(event) => setFilters({ ...filters, sensitiveOnly: event.target.checked })}
          />
          仅敏感访问
        </label>
        <button type="submit" className="adm-btn primary">
          查询
        </button>
      </form>

      <ErrorNote error={list.error} onRetry={list.reload} />
      {list.loading && !list.data && <Loading />}
      {list.data && (list.data.data.length === 0 ? (
        <Empty>没有符合条件的审计记录。</Empty>
      ) : (
        <DataTable head={["时间", "动作", "操作者", "对象", "理由", "敏感", "请求号"]}>
          {list.data.data.map((row) => (
            <tr key={row.id}>
              <td className="small muted">{formatDateTime(row.createdAt)}</td>
              <td className="small">{row.action}</td>
              <td className="small">
                {row.actorType}
                <span className="muted mono"> {String(row.actorId ?? "").slice(0, 8)}</span>
              </td>
              <td className="small">
                {row.resourceType ?? "—"}
                <span className="muted mono"> {String(row.resourceId ?? "").slice(0, 8)}</span>
              </td>
              <td className="small muted" style={{ maxWidth: 240 }}>
                {row.reason ?? "—"}
              </td>
              <td>{row.sensitiveAccess && <Badge tone="danger">敏感</Badge>}</td>
              <td className="mono small muted">{String(row.requestId ?? "").slice(0, 14)}</td>
            </tr>
          ))}
        </DataTable>
      ))}
    </section>
  );
}
