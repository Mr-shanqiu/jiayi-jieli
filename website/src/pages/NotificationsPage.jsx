import React, { useEffect, useState } from "react";
import { api, ApiError } from "../api/client.js";
import { UserShell } from "./UserShell.jsx";
import { Check, BellSimple, BellSlash } from "@phosphor-icons/react";

/** 通知：全部/未读筛选；点击标记已读并跳转业务页。 */
export function NotificationsPage() {
  const [items, setItems] = useState([]);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [state, setState] = useState("loading");
  const [error, setError] = useState(null);
  const [cursor, setCursor] = useState(null);
  const [unreadCount, setUnreadCount] = useState(0);

  async function load({ append = false, unread = unreadOnly, next = null } = {}) {
    setState(append ? "loadingMore" : "loading");
    try {
      const result = await api.notifications({ unread, cursor: next });
      const incoming = result.data.items;
      setItems((prev) => (append ? [...prev, ...incoming] : incoming));
      setCursor(result.data.nextCursor);
      setUnreadCount(result.data.unreadCount);
      setState("ready");
    } catch (err) {
      setError(err.message);
      setState("error");
    }
  }

  useEffect(() => {
    load({ unread: unreadOnly });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unreadOnly]);

  async function markRead(item) {
    if (!item.readAt) {
      try {
        await api.markNotificationRead(item.id);
        setItems((prev) => prev.map((entry) => (entry.id === item.id ? { ...entry, readAt: new Date().toISOString() } : entry)));
        setUnreadCount((value) => Math.max(0, value - 1));
      } catch (err) {
        setError(err.message);
      }
    }
    if (item.targetPath && item.targetPath.startsWith("/")) {
      window.location.assign(item.targetPath);
    }
  }

  async function markAll() {
    try {
      await api.markAllNotificationsRead(new Date().toISOString());
      setItems((prev) => prev.map((entry) => ({ ...entry, readAt: entry.readAt ?? new Date().toISOString() })));
      setUnreadCount(0);
    } catch (err) {
      setError(err.message);
    }
  }

  return (
    <UserShell title="通知" subtitle={unreadCount > 0 ? `${unreadCount} 条未读` : "暂无未读通知"}>
      <div className="tabs-row">
        <button className={!unreadOnly ? "active" : ""} onClick={() => setUnreadOnly(false)} aria-pressed={!unreadOnly}>
          全部
        </button>
        <button className={unreadOnly ? "active" : ""} onClick={() => setUnreadOnly(true)} aria-pressed={unreadOnly}>
          未读
        </button>
        <button className="text-link push-right" onClick={markAll} disabled={unreadCount === 0}>
          <Check size={16} /> 全部标为已读
        </button>
      </div>
      {state === "loading" && <p className="muted">正在读取通知…</p>}
      {state === "error" && (
        <div className="state-block" role="alert">
          <p className="form-error">{error}</p>
          <button className="button secondary" onClick={() => load()}>
            重试
          </button>
        </div>
      )}
      {state !== "loading" && state !== "error" && items.length === 0 && (
        <div className="empty-inline">
          {unreadOnly ? <BellSlash size={28} /> : <BellSimple size={28} />}
          <p>{unreadOnly ? "没有未读通知。" : "还没有通知。"}</p>
        </div>
      )}
      <ul className="notification-list">
        {items.map((item) => (
          <li key={item.id} className={item.readAt ? "read" : "unread"}>
            <button onClick={() => markRead(item)}>
              <span className="notification-dot" aria-hidden="true" />
              <div>
                <p>
                  <strong>{item.title}</strong>
                  <span className="muted small">{new Date(item.createdAt).toLocaleString("zh-CN")}</span>
                </p>
                <p className="muted">{item.body}</p>
              </div>
            </button>
          </li>
        ))}
      </ul>
      {cursor && (
        <button className="button secondary" onClick={() => load({ append: true, next: cursor })} disabled={state === "loadingMore"}>
          {state === "loadingMore" ? "正在加载…" : "加载更多"}
        </button>
      )}
      {error && state === "ready" && <p className="form-error" role="alert">{error}</p>}
    </UserShell>
  );
}
