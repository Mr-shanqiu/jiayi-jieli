import React, { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Heart, HeartBreak } from "@phosphor-icons/react";
import { api, ApiError } from "../api/client.js";
import { UserShell } from "./UserShell.jsx";
import { formatFen } from "../components/DressCard.jsx";

/** 收藏：包含已下架条目并标“暂不可借”，不隐藏历史。 */
export function FavoritesPage() {
  const [items, setItems] = useState(null);
  const [nextCursor, setNextCursor] = useState(null);
  const [state, setState] = useState("loading");
  const [error, setError] = useState(null);

  async function load(cursor = null) {
    setState(cursor ? "loadingMore" : "loading");
    try {
      const result = await api.favorites({ cursor, limit: 20 });
      setItems((prev) => (cursor ? [...prev, ...result.data.items] : result.data.items));
      setNextCursor(result.data.nextCursor);
      setState("ready");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "收藏读取失败。");
      setState("error");
    }
  }

  useEffect(() => {
    load();
  }, []);

  async function remove(dressId) {
    try {
      await api.removeFavorite(dressId);
      setItems((prev) => prev.filter((item) => item.dressId !== dressId));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "取消收藏失败。");
    }
  }

  return (
    <UserShell title="收藏" subtitle="已下架的礼服会保留在这里，并标注暂不可借。">
      {state === "loading" && <p className="muted">正在读取收藏…</p>}
      {state === "error" && (
        <div className="state-block" role="alert">
          <p className="form-error">{error}</p>
          <button className="button secondary" onClick={() => load()}>
            重试
          </button>
        </div>
      )}
      {state !== "loading" && state !== "error" && items && items.length === 0 && (
        <div className="empty-inline">
          <HeartBreak size={28} />
          <p>还没有收藏的礼服。</p>
          <Link className="button secondary" to="/dresses">
            去礼服目录看看
          </Link>
        </div>
      )}
      {items && items.length > 0 && (
        <ul className="favorite-list">
          {items.map((item) => (
            <li key={item.dressId} className={item.borrowable ? "" : "unavailable"}>
              {item.coverUrl ? (
                <img src={item.coverUrl} alt={item.title} loading="lazy" />
              ) : (
                <span className="favorite-placeholder">暂无照片</span>
              )}
              <div>
                <h3>
                  {item.borrowable ? <Link to={`/dresses/${item.dressId}`}>{item.title}</Link> : item.title}
                </h3>
                <p className="muted small">
                  {item.cityName ?? "城市待补充"}
                  {item.sizeLabels.length ? ` · ${item.sizeLabels.join(" / ")} 码` : ""}
                  {item.cleaningCapFen !== null ? ` · 清洗上限 ¥${formatFen(item.cleaningCapFen)}` : ""}
                  {item.depositFen !== null ? (item.depositFen > 0 ? ` · 押金 ¥${formatFen(item.depositFen)}` : " · 免押金") : ""}
                </p>
                {item.unavailableLabel && <span className="pill muted-pill">{item.unavailableLabel}</span>}
              </div>
              <button className="text-link" onClick={() => remove(item.dressId)}>
                <Heart weight="fill" size={16} /> 取消收藏
              </button>
            </li>
          ))}
        </ul>
      )}
      {nextCursor && (
        <div className="load-more">
          <button className="button secondary" onClick={() => load(nextCursor)} disabled={state === "loadingMore"}>
            {state === "loadingMore" ? "加载中…" : "加载更多"}
          </button>
        </div>
      )}
    </UserShell>
  );
}
