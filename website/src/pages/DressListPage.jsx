import React, { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { MagnifyingGlass } from "@phosphor-icons/react";
import { api, ApiError } from "../api/client.js";
import { SiteHeader, SiteFooter } from "../components/SiteChrome.jsx";
import { DressCard } from "../components/DressCard.jsx";

/**
 * 礼服目录：筛选条件反映到 URL（不含个人数据），刷新与返回保留筛选。
 * 日期筛选按完整占用区间由后端计算；无结果提供“清除筛选”，不混入不符合的礼服。
 */
const CATEGORIES = [
  { value: "", label: "全部礼服" },
  { value: "WEDDING_DRESS", label: "白婚纱" },
  { value: "CHINESE_BRIDAL", label: "中式嫁衣" },
  { value: "TOAST_DRESS", label: "敬酒礼服" },
];

const SIZE_OPTIONS = ["", "XS", "S", "M", "L", "XL", "ADJUSTABLE"];
const SIZE_LABELS = { "": "全部尺码", XS: "XS", S: "S", M: "M", L: "L", XL: "XL", ADJUSTABLE: "可调节" };

const CITIES = [
  { value: "", label: "全部城市" },
  { value: "330100", label: "杭州" },
  { value: "320500", label: "苏州" },
  { value: "310100", label: "上海" },
  { value: "110100", label: "北京" },
  { value: "440100", label: "广州" },
  { value: "440300", label: "深圳" },
  { value: "510100", label: "成都" },
];

const DEPOSIT_OPTIONS = [
  { value: "", label: "全部押金" },
  { value: "0", label: "免押金" },
  { value: "20000", label: "¥200" },
  { value: "50000", label: "¥500" },
];

export function DressListPage() {
  const [params, setParams] = useSearchParams();
  const [expanded, setExpanded] = useState(false);
  const [items, setItems] = useState([]);
  const [nextCursor, setNextCursor] = useState(null);
  const [state, setState] = useState("loading");
  const [error, setError] = useState(null);
  const [loadingMore, setLoadingMore] = useState(false);

  const filters = useMemo(
    () => ({
      q: params.get("q") ?? "",
      category: params.get("category") ?? "",
      cityCode: params.get("cityCode") ?? "",
      size: params.get("size") ?? "",
      useStart: params.get("useStart") ?? "",
      useEnd: params.get("useEnd") ?? "",
      depositFen: params.get("depositFen") ?? "",
      sort: params.get("sort") ?? "newest",
    }),
    [params],
  );

  const queryString = params.toString();

  useEffect(() => {
    let active = true;
    setState("loading");
    setError(null);
    const payload = {};
    for (const [key, value] of Object.entries(filters)) if (value) payload[key] = value;
    payload.limit = 12;
    api
      .dresses(payload)
      .then((result) => {
        if (!active) return;
        setItems(result.data.items);
        setNextCursor(result.data.nextCursor);
        setState("ready");
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof ApiError ? err.message : "礼服列表读取失败。");
        setState("error");
      });
    return () => {
      active = false;
    };
  }, [queryString]); // eslint-disable-line react-hooks/exhaustive-deps

  function update(key, value) {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    next.delete("cursor");
    if (key === "useStart" && value && (!filters.useEnd || filters.useEnd < value)) next.set("useEnd", value);
    if (key === "useEnd" && value && !filters.useStart) next.set("useStart", value);
    if (!value && (key === "useStart" || key === "useEnd")) {
      next.delete("useStart");
      next.delete("useEnd");
    }
    setParams(next, { replace: true });
  }

  function reset() {
    setParams(new URLSearchParams(), { replace: true });
  }

  async function loadMore() {
    if (!nextCursor) return;
    setLoadingMore(true);
    try {
      const payload = { limit: 12, cursor: nextCursor };
      for (const [key, value] of Object.entries(filters)) if (value) payload[key] = value;
      const result = await api.dresses(payload);
      setItems((prev) => [...prev, ...result.data.items]);
      setNextCursor(result.data.nextCursor);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "加载更多失败。");
    } finally {
      setLoadingMore(false);
    }
  }

  const hasFilters = Object.entries(filters).some(([key, v]) => key !== "sort" && v);
  const showFilters = expanded || params.has("search");
  function toggleFilters() {
    if (params.has("search")) update("search", "");
    setExpanded(!showFilters);
  }

  return (
    <>
      <SiteHeader current="dresses" />
      <main className="listing-page" id="top">
        <div className="container">
          <div className="section-heading listing-heading">
            <div>
              <h1>寻找嫁衣</h1>
            </div>
            <Link className="save-filter" to="/me/favorites">
              我的心愿单
            </Link>
          </div>

          <div className="category-tabs" aria-label="礼服分类">
            {CATEGORIES.map((item) => (
              <button
                key={item.value || "all"}
                onClick={() => update("category", item.value)}
                className={filters.category === item.value ? "active" : ""}
                aria-pressed={filters.category === item.value}
              >
                {item.label}
              </button>
            ))}
          </div>

          <div className="filter-tools">
            <button
              className="text-link"
              aria-controls="dress-filters"
              aria-expanded={showFilters}
              onClick={toggleFilters}
            >
              {showFilters ? "收起筛选" : "搜索与筛选"}
            </button>
            {hasFilters && (
              <button className="text-link" onClick={reset}>
                清除筛选
              </button>
            )}
          </div>
          <div id="dress-filters" className={showFilters ? "filters expanded" : "filters"}>
            <label className="search-input">
              <MagnifyingGlass />
              <input
                aria-label="搜索名称或故事"
                placeholder="搜索名称或故事"
                value={filters.q}
                maxLength={80}
                onChange={(event) => update("q", event.target.value)}
              />
            </label>
            <label>
              <span>使用开始</span>
              <input
                aria-label="使用开始日期"
                type="date"
                value={filters.useStart}
                onChange={(event) => update("useStart", event.target.value)}
              />
            </label>
            <label>
              <span>使用结束</span>
              <input
                aria-label="使用结束日期"
                type="date"
                value={filters.useEnd}
                min={filters.useStart || undefined}
                onChange={(event) => update("useEnd", event.target.value)}
              />
            </label>
            <label>
              <span>尺码</span>
              <select
                aria-label="按尺码筛选"
                value={filters.size}
                onChange={(event) => update("size", event.target.value)}
              >
                {SIZE_OPTIONS.map((value) => (
                  <option key={value || "all"} value={value}>
                    {SIZE_LABELS[value]}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>城市</span>
              <select
                aria-label="按城市筛选"
                value={filters.cityCode}
                onChange={(event) => update("cityCode", event.target.value)}
              >
                {CITIES.map((city) => (
                  <option key={city.value || "all"} value={city.value}>
                    {city.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>押金</span>
              <select
                aria-label="按押金筛选"
                value={filters.depositFen}
                onChange={(event) => update("depositFen", event.target.value)}
              >
                {DEPOSIT_OPTIONS.map((option) => (
                  <option key={option.value || "all"} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>排序</span>
              <select
                aria-label="排序方式"
                value={filters.sort}
                onChange={(event) => update("sort", event.target.value)}
              >
                <option value="newest">最新加入</option>
                <option value="cleaning_asc">清洗费从低到高</option>
              </select>
            </label>
          </div>

          <div className="result-meta">
            <span aria-live="polite">
              {state === "ready"
                ? `${items.length} 件礼服`
                : state === "loading"
                  ? "正在读取礼服…"
                  : "暂时无法显示结果"}
              {state === "ready" && filters.useStart && filters.useEnd
                ? ` · 按 ${filters.useStart} 至 ${filters.useEnd} 的完整占用区间筛选`
                : ""}
            </span>
            <span>免租金 · 清洗费多退不补</span>
          </div>

          {state === "loading" && <p className="muted">正在读取礼服…</p>}

          {state === "error" && (
            <div className="state-block" role="alert">
              <p className="form-error">{error}</p>
              <button className="button secondary" onClick={reset}>
                清除筛选
              </button>
            </div>
          )}

          {state === "ready" && items.length === 0 && (
            <div className="empty-state">
              <MagnifyingGlass size={36} />
              <h3>{hasFilters ? "暂时没有符合条件的嫁衣" : "暂时还没有公开的礼服"}</h3>
              <p>
                {hasFilters
                  ? "试试换一个尺码、城市或日期。我们不会为了凑数展示不满足条件的礼服。"
                  : "礼服通过审核并开放申请后才会出现在目录里。"}
              </p>
              {hasFilters && (
                <button className="button secondary" onClick={reset}>
                  清除筛选，查看全部
                </button>
              )}
            </div>
          )}

          {state === "ready" && items.length > 0 && (
            <>
              <div className="dress-grid">
                {items.map((dress) => (
                  <DressCard key={dress.id} dress={dress} />
                ))}
              </div>
              {nextCursor && (
                <div className="load-more">
                  <button className="button secondary" onClick={loadMore} disabled={loadingMore}>
                    {loadingMore ? "加载中…" : "加载更多"}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </main>
      <SiteFooter />
    </>
  );
}
