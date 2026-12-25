import { DEMO_DRESSES, HOW_IT_WORKS } from "./samples.js";

const key = "jiayi.demo.v2";
const empty = { favorites: [], orders: [], listings: [], letters: [] };
let state = empty;
let saved = true;
try {
  const data = JSON.parse(sessionStorage.getItem(key));
  if (data && Object.keys(empty).every((k) => Array.isArray(data[k]))) state = data;
} catch {
  saved = false;
}

const listeners = new Set();
export const snapshot = () => state;
export const canSave = () => saved;
export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
function save(change) {
  state = { ...state, ...change };
  try {
    sessionStorage.setItem(key, JSON.stringify(state));
  } catch {
    saved = false;
  }
  listeners.forEach((fn) => fn());
}
export function resetDemo() {
  save(empty);
}

export const today = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
export function day(date, delta) {
  return new Date(Date.parse(date + "T00:00:00Z") + delta * 86400000).toISOString().slice(0, 10);
}
export function dateError(start, end, now = today()) {
  if (
    ![start, end].every(
      (d) => /^\d{4}-\d\d-\d\d$/.test(d) && Number.isFinite(Date.parse(d)) && day(d, 0) === d,
    )
  )
    return "请选择开始和结束日期。";
  if (start < day(now, 14) || start > day(now, 180)) return "请提前 14 至 180 天选择婚期。";
  if (end < start || end > day(start, 6)) return "使用期为 1 至 7 天，结束日期不能早于开始日期。";
  return "";
}
export function schedule(start, end) {
  return { start: day(start, -7), receive: day(start, -3), sendBack: day(end, 2), endExclusive: day(end, 9) };
}
export function conflicts(a, b) {
  return a.start < b.endExclusive && b.start < a.endExclusive;
}
export function ranges(id) {
  const i = DEMO_DRESSES.findIndex((d) => d.id === id);
  const booked = i < 0 ? [] : [schedule(day(today(), 42 + i * 20), day(today(), 43 + i * 20))];
  return booked.concat(
    state.orders.filter((o) => o.dress.id === id && o.stage < 5).map((o) => schedule(o.start, o.end)),
  );
}
export function available(id, start, end) {
  return !dateError(start, end) && !ranges(id).some((r) => conflicts(r, schedule(start, end)));
}
export function settlement(dress, actual) {
  const cost = Math.min(dress.cleaningCapFen, Math.max(0, actual));
  const difference = dress.cleaningCapFen - cost;
  return {
    cost,
    difference,
    refund: dress.depositFen + difference,
    total: dress.cleaningCapFen + dress.depositFen,
  };
}
const base = import.meta.env?.BASE_URL || "./";
export function catalog() {
  return [...state.listings, ...DEMO_DRESSES].map((d) => ({
    ...d,
    demoOnly: true,
    isFavorite: state.favorites.includes(d.id),
    coverUrl: base + d.coverUrl.slice(1),
    photos: d.photos.map((url, i) => ({
      id: i,
      url: base + url.slice(1),
      alt: d.title + " · 照片 " + (i + 1),
    })),
  }));
}
export function publishSample(templateId, depositFen, cleaningCapFen) {
  const template = DEMO_DRESSES.find((d) => d.id === templateId);
  if (
    !template ||
    ![0, 20000, 50000].includes(depositFen) ||
    depositFen > template.agreedValueFen ||
    !Number.isInteger(cleaningCapFen) ||
    cleaningCapFen < 0 ||
    cleaningCapFen > 30000
  )
    return null;
  const dress = {
    ...template,
    id: "sample-" + (state.listings.length + 1),
    title: template.title + " · 分享 " + (state.listings.length + 1),
    owner: { ...template.owner, nickname: "我" },
    ownSample: true,
    depositFen,
    cleaningCapFen,
  };
  save({ listings: [dress, ...state.listings] });
  return dress.id;
}
export function startOrder(id, start, end, role) {
  const dress = catalog().find((d) => d.id === id);
  if (
    !["owner", "borrower"].includes(role) ||
    !dress ||
    (role === "owner") !== !!dress.ownSample ||
    !available(id, start, end)
  )
    return null;
  const order = { id: String(state.orders.length + 1), dress, start, end, role, stage: 0 };
  save({ orders: [order, ...state.orders] });
  return order.id;
}
export function advance(id, expected, actual = 0) {
  const current = state.orders.find((o) => o.id === id);
  if (
    !current ||
    current.stage !== expected ||
    expected < 0 ||
    expected >= 5 ||
    !Number.isSafeInteger(actual) ||
    actual < 0 ||
    actual > 100000
  )
    return;
  const updated = { ...current, stage: expected + 1, actual };
  save({ orders: state.orders.map((o) => (o === current ? updated : o)) });
}
export function decline(id) {
  save({ orders: state.orders.map((o) => (o.id === id && o.stage === 0 ? { ...o, stage: 6 } : o)) });
}
export function leaveLetter(id, text) {
  if (
    !state.orders.some((o) => o.id === id && o.stage === 5 && o.role === "borrower") ||
    !text.trim() ||
    state.letters.some((l) => l.id === id)
  )
    return;
  save({ letters: [{ id, text: text.trim().slice(0, 160) }, ...state.letters] });
}

export function demoRequest(path, method = "GET") {
  const url = new URL(path, "https://demo.invalid");
  const f = Object.fromEntries(url.searchParams);
  const items = catalog();
  const error = (status, message) => ({ status, error: { message } });
  const favorite = url.pathname.match(/^\/me\/favorites\/([^/]+)$/);
  if (favorite && ["PUT", "DELETE"].includes(method) && items.some((d) => d.id === favorite[1])) {
    const rest = state.favorites.filter((id) => id !== favorite[1]);
    save({ favorites: method === "PUT" ? [...rest, favorite[1]] : rest });
    return { data: {} };
  }
  if (method !== "GET") return error(403, "体验版仅支持模拟操作。");
  if (url.pathname === "/home")
    return { data: { featuredDresses: items.filter((d) => !d.ownSample), howItWorks: HOW_IT_WORKS } };
  if (url.pathname === "/dresses") {
    if (f.useStart || f.useEnd) {
      const reason = dateError(f.useStart, f.useEnd);
      if (reason) return error(400, reason);
    }
    const matches = items.filter(
      (d) =>
        (!f.q || (d.title + d.story).includes(f.q.trim())) &&
        (!f.category || d.category === f.category) &&
        (!f.cityCode || d.cityCode === f.cityCode) &&
        (!f.size || (f.size === "ADJUSTABLE" ? d.measurements.adjustable : d.sizeLabels.includes(f.size))) &&
        (!f.depositFen || d.depositFen === Number(f.depositFen)) &&
        (!f.useStart || !f.useEnd || available(d.id, f.useStart, f.useEnd)),
    );
    if (f.sort === "cleaning_asc") matches.sort((a, b) => a.cleaningCapFen - b.cleaningCapFen);
    return { data: { items: matches.slice(0, Number(f.limit) || matches.length), nextCursor: null } };
  }
  const item = items.find((d) => "/dresses/" + d.id === url.pathname);
  if (item) return { data: item };
  return error(404, "没有找到这件嫁衣。");
}
