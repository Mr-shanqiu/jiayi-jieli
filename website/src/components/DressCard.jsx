import React, { useState } from "react";
import { Link, useNavigate, useLocation } from "react-router-dom";
import { Heart, MapPin } from "@phosphor-icons/react";
import { api, ApiError } from "../api/client.js";
import { useAuth } from "../auth/AuthContext.jsx";

/**
 * 礼服卡片：金额全部来自后端（清洗上限、可退押金），不前端拼接。
 * 收藏需登录；未登录点击时跳到登录页并带回跳路径。
 */
export function DressCard({ dress, onChange }) {
  const { user } = useAuth();
  const { search } = useLocation();
  const detail = "/dresses/" + dress.id + (dress.demoOnly ? search : "");
  const navigate = useNavigate();
  const [favorited, setFavorited] = useState(!!dress.isFavorite);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  async function toggleFavorite(event) {
    event.preventDefault();
    event.stopPropagation();
    if (!user && !dress.demoOnly) {
      navigate(`/login?from=/dresses/${dress.id}`);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (favorited) await api.removeFavorite(dress.id);
      else await api.addFavorite(dress.id);
      setFavorited(!favorited);
      onChange?.();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "操作失败，请重试。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <article className="dress-card">
      <div className="card-image">
        <Link className="photo-button" to={detail} aria-label={`查看${dress.title}`}>
          {dress.coverUrl ? (
            <img src={dress.coverUrl} alt={dress.title} loading="lazy" />
          ) : (
            <span className="card-placeholder">暂无照片</span>
          )}
        </Link>
        <button
          className={`favorite-button ${favorited ? "saved" : ""}`}
          aria-label={`${favorited ? "取消收藏" : "收藏"}${dress.title}`}
          aria-pressed={favorited}
          onClick={toggleFavorite}
          disabled={busy}
        >
          <Heart weight={favorited ? "fill" : "light"} />
        </button>
        <span className="free-badge">{dress.depositFen > 0 ? `押金 ¥${formatFen(dress.depositFen)} 可退` : "免押金"}</span>
      </div>
      <Link className="card-title" to={detail}>
        {dress.title}
      </Link>
      <p>
        <span>
          <MapPin size={14} /> {dress.cityName ?? "城市待补充"}
        </span>
        <span>{dress.sizeLabels.length ? `${dress.sizeLabels.join(" / ")} 码` : "尺码待确认"}</span>
      </p>
      <div className="card-fee">
        <span>清洗费上限</span>
        <strong>¥{formatFen(dress.cleaningCapFen)}</strong>
        <small>{dress.availabilityLabel}</small>
      </div>
      {error && (
        <p className="form-error small" role="alert">
          {error}
        </p>
      )}
    </article>
  );
}

/** 分金额转元显示，避免浮点误差：分 → “128” / “128.50”。 */
export function formatFen(fen) {
  if (fen === null || fen === undefined) return "—";
  const yuan = fen / 100;
  return Number.isInteger(yuan) ? String(yuan) : yuan.toFixed(2);
}
