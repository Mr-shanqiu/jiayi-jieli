import React, { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowRight, CircleNotch, WarningCircle } from "@phosphor-icons/react";
import { api, ApiError } from "../api/client.js";
import { UserShell } from "./UserShell.jsx";
import { formatFen } from "../components/DressCard.jsx";
import { PaymentPanel, OrderFunds } from "../components/PaymentPanel.jsx";
import {
  ConfirmOutboundPanel,
  ConfirmReturnPanel,
  ContactCard,
  OrderTimeline,
  ReceivePanel,
  ReturnPanel,
} from "../components/Fulfillment.jsx";
import { DisputePanel } from "../components/Dispute.jsx";

/**
 * 我的借用：按状态筛选借入订单。
 * 待审可撤回；已批准未支付可取消并释放档期。已确认后的取消只能提交申请，由运营处理。
 */
const STATE_LABELS = {
  REQUESTED: "等待衣主处理",
  AWAITING_PAYMENT: "待支付",
  CONFIRMED: "已确认",
  OUTBOUND: "寄出中",
  IN_USE: "使用中",
  RETURNING: "归还中",
  INSPECTING: "验收中",
  CLEANING: "清洗结算中",
  COMPLETED: "已完成",
  REJECTED: "未通过",
  CANCELLED: "已取消",
  EXPIRED: "已过期",
};

const FILTERS = [
  { key: "", label: "全部" },
  { key: "REQUESTED", label: "待处理" },
  { key: "AWAITING_PAYMENT", label: "待支付" },
  { key: "IN_USE", label: "使用中" },
  { key: "COMPLETED", label: "已完成" },
];

const CANCEL_REASONS = [
  ["CHANGED_PLAN", "计划有变"],
  ["NO_LONGER_NEEDED", "不需要了"],
  ["FOUND_OTHER_DRESS", "选了别的嫁衣"],
  ["OTHER", "其他原因"],
];

export function BorrowingPage() {
  const [items, setItems] = useState([]);
  const [state, setState] = useState("loading");
  const [error, setError] = useState(null);
  const [filter, setFilter] = useState("");
  const [cursor, setCursor] = useState(null);
  const [busyId, setBusyId] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [actionNotice, setActionNotice] = useState(null);
  const [cancelTarget, setCancelTarget] = useState(null);
  const [cancelConfirmedTarget, setCancelConfirmedTarget] = useState(null);
  const [cancelReason, setCancelReason] = useState("CHANGED_PLAN");
  const [cancelNote, setCancelNote] = useState("");
  const [expanded, setExpanded] = useState(null);
  const [paymentsMode, setPaymentsMode] = useState("live");
  const [handoverByOrder, setHandoverByOrder] = useState({});

  useEffect(() => {
    let active = true;
    api
      .home()
      .then((result) => active && setPaymentsMode(result.data.publicConfig?.paymentsMode ?? "live"))
      .catch(() => null);
    return () => {
      active = false;
    };
  }, []);

  /** 时间线里取“等待我确认”的收回交接事件，用于确认按钮。 */
  const loadHandovers = useCallback(async (orderList) => {
    const targets = orderList.filter((order) => order.state === "RETURNING");
    if (targets.length === 0) return;
    const entries = await Promise.all(
      targets.map(async (order) => {
        try {
          const result = await api.orderTimeline(order.id);
          const pending = [...result.data.handovers]
            .reverse()
            .find((handover) => handover.direction === "RETURN" && !handover.counterpartConfirmedAt);
          return [order.id, pending?.id ?? null];
        } catch {
          return [order.id, null];
        }
      }),
    );
    setHandoverByOrder((current) => ({ ...current, ...Object.fromEntries(entries) }));
  }, []);

  const load = useCallback(
    async (nextFilter, nextCursor, { append = false } = {}) => {
      setState(append ? "more" : "loading");
      setError(null);
      try {
        const result = await api.orders({ role: "borrower", state: nextFilter || undefined, cursor: nextCursor || undefined });
        setItems((current) => (append ? [...current, ...result.data.items] : result.data.items));
        setCursor(result.data.nextCursor);
        setState("ready");
        loadHandovers(result.data.items);
      } catch (err) {
        setError(err instanceof ApiError ? err.message : "读取失败，请重试。");
        setState("error");
      }
    },
    [loadHandovers],
  );

  useEffect(() => {
    load(filter, null);
  }, [filter, load]);

  async function cancelOrder(order) {
    setBusyId(order.id);
    setActionError(null);
    try {
      await api.cancelOrder(order.id, order.version, cancelReason, cancelNote.trim() || undefined);
      setCancelTarget(null);
      setCancelNote("");
      await load(filter, null);
    } catch (err) {
      if (err instanceof ApiError && err.code === "VERSION_CONFLICT") {
        setActionError("订单刚刚有变化，已为你刷新，请确认后再操作。");
        await load(filter, null);
      } else {
        setActionError(err instanceof ApiError ? err.message : "操作失败，请重试。");
      }
    } finally {
      setBusyId(null);
    }
  }

  async function cancelConfirmed(order) {
    setBusyId(order.id);
    setActionError(null);
    try {
      const result = await api.cancelConfirmedOrder(order.id, { expectedVersion: order.version, reasonCode: cancelReason });
      setCancelConfirmedTarget(null);
      setCancelNote("");
      setActionNotice(
        result.data.refund
          ? `订单已取消，¥${formatFen(result.data.refund.totalFen)} 将原路退回；到账前会显示处理中。`
          : "订单已取消。",
      );
      await load(filter, null);
    } catch (err) {
      if (err instanceof ApiError && err.code === "ORDER_STATE_CONFLICT") {
        setActionError(err.message);
        await load(filter, null);
      } else if (err instanceof ApiError && err.code === "VERSION_CONFLICT") {
        setActionError("订单刚刚有变化，已为你刷新，请确认后再操作。");
        await load(filter, null);
      } else {
        setActionError(err instanceof ApiError ? err.message : "操作失败，请重试。");
      }
    } finally {
      setBusyId(null);
    }
  }

  return (
    <UserShell title="我的借用" subtitle="这里显示你发出的借用申请与进度；衣主同意前不会占用档期。">
      <div className="tabs-row" role="tablist" aria-label="订单状态筛选">
        {FILTERS.map((item) => (
          <button
            key={item.key}
            role="tab"
            aria-selected={filter === item.key}
            className={filter === item.key ? "active" : ""}
            onClick={() => setFilter(item.key)}
          >
            {item.label}
          </button>
        ))}
        <Link className="text-link push-right" to="/dresses">
          继续浏览 <ArrowRight size={14} />
        </Link>
      </div>

      {actionError && (
        <p className="form-error" role="alert">
          {actionError}
        </p>
      )}
      {actionNotice && (
        <p className="form-success" role="status">
          {actionNotice}
        </p>
      )}

      {state === "loading" && <p className="muted">正在读取申请…</p>}

      {state === "error" && (
        <div className="state-block" role="alert">
          <p className="form-error">{error}</p>
          <button className="button secondary" onClick={() => load(filter, null)}>
            重试
          </button>
        </div>
      )}

      {state !== "loading" && state !== "error" && items.length === 0 && (
        <div className="empty-inline">
          <p>{filter ? "这个状态下还没有申请。" : "还没有借用记录。"}</p>
          <p className="muted">看到喜欢的嫁衣，可以先收藏，选好婚期再申请。</p>
          <Link className="button secondary" to="/dresses">
            去礼服目录
          </Link>
        </div>
      )}

      {items.length > 0 && (
        <ul className="order-list">
          {items.map((order) => (
            <li key={order.id}>
              <div className="order-thumb">
                {order.dress.coverUrl ? (
                  <img src={order.dress.coverUrl} alt={order.dress.title} />
                ) : (
                  <span className="favorite-placeholder">暂无照片</span>
                )}
              </div>
              <div className="order-body">
                <div className="order-title-row">
                  <h3>
                    <Link to={`/dresses/${order.dress.id}`}>{order.dress.title}</Link>
                  </h3>
                  <span className={`order-state state-${order.state.toLowerCase()}`}>
                    {STATE_LABELS[order.state] ?? order.state}
                  </span>
                </div>
                <p className="muted small">
                  申请号 {order.orderNo} · 使用 {order.useStart} 至 {order.useEnd}
                  {order.dress.cityName ? ` · ${order.dress.cityName}` : ""}
                </p>
                <p className="muted small">
                  完整占用区间 {order.schedule.occupiedStart} 至 {order.schedule.occupiedEndExclusive}（含运输与清洗）
                </p>
                <p className="order-next">
                  {order.nextAction}
                  {order.state === "REQUESTED" && ` · ${formatDateTime(order.reviewExpiresAt)} 截止`}
                  {order.state === "AWAITING_PAYMENT" && order.holdExpiresAt && ` · ${formatDateTime(order.holdExpiresAt)} 前完成支付`}
                </p>
                <p className="muted small">
                  清洗费上限 ¥{formatFen(order.amounts.cleaningCapFen)} · 押金 ¥{formatFen(order.amounts.depositFen)} · 合计 ¥
                  {formatFen(order.amounts.totalFen)}
                </p>
                {order.state === "AWAITING_PAYMENT" && (
                  <PaymentPanel order={order} mockMode={paymentsMode === "mock"} onChanged={() => load(filter, null)} compact />
                )}
                {["CONFIRMED", "OUTBOUND", "IN_USE", "RETURNING"].includes(order.state) && (
                  <ContactCard orderId={order.id} canView />
                )}
                <OrderFunds orderId={order.id} />

                {["OUTBOUND", "IN_USE", "RETURNING"].includes(order.state) && (
                  <div className="fulfill-block">
                    <button className="text-link" onClick={() => setExpanded(expanded === order.id ? null : order.id)}>
                      {expanded === order.id ? "收起履约操作" : "查看履约操作与进度"}
                    </button>
                    {expanded === order.id && (
                      <>
                        <OrderTimeline orderId={order.id} />
                        {order.state === "OUTBOUND" && order.deliveryMethod === "SAME_CITY" && (
                          <ConfirmOutboundPanel
                            order={order}
                            onDone={(message) => {
                              if (message) setActionNotice(message);
                              load(filter, null);
                            }}
                          />
                        )}
                        {order.state === "OUTBOUND" && order.deliveryMethod !== "SAME_CITY" && (
                          <ReceivePanel
                            order={order}
                            onDone={(message) => {
                              if (message) setActionNotice(message);
                              load(filter, null);
                            }}
                          />
                        )}
                        {order.state === "IN_USE" && (
                          <ReturnPanel
                            order={order}
                            onDone={(message) => {
                              if (message) setActionNotice(message);
                              load(filter, null);
                            }}
                          />
                        )}
                        {order.state === "RETURNING" && (
                          handoverByOrder[order.id] ? (
                            <ConfirmReturnPanel
                              order={order}
                              handoverEventId={handoverByOrder[order.id]}
                              onDone={(message) => {
                                if (message) setActionNotice(message);
                                load(filter, null);
                              }}
                            />
                          ) : (
                            <p className="muted small">衣主还没有声明收回实物；收到衣主的收回记录后再确认。</p>
                          )
                        )}
                      </>
                    )}
                  </div>
                )}

                {order.state === "INSPECTING" && (
                  <p className="notice small" role="status">
                    衣主正在验收，48 小时内会给出结果；逾期系统会按规则退回押金。你可以在下方查看进度。
                  </p>
                )}
                {["INSPECTING", "CLEANING", "COMPLETED"].includes(order.state) && (
                  <div className="fulfill-block">
                    <button className="text-link" onClick={() => setExpanded(expanded === order.id ? null : order.id)}>
                      {expanded === order.id ? "收起进度" : "查看进度与资金"}
                    </button>
                    {expanded === order.id && (
                      <>
                        <OrderTimeline orderId={order.id} />
                        <DisputePanel
                          orderId={order.id}
                          role="BORROWER"
                          canOpen={["OUTBOUND", "IN_USE", "RETURNING", "INSPECTING", "CLEANING", "COMPLETED"].includes(order.state)}
                          refreshKey={order.version}
                          onChanged={() => load(filter, null)}
                        />
                      </>
                    )}
                  </div>
                )}

                <div className="order-actions">
                  {order.state === "REQUESTED" && (
                    <button className="text-link" onClick={() => setCancelTarget(order)} disabled={busyId === order.id}>
                      撤回申请
                    </button>
                  )}
                  {order.state === "AWAITING_PAYMENT" && (
                    <button className="text-link" onClick={() => setCancelTarget(order)} disabled={busyId === order.id}>
                      取消并释放档期
                    </button>
                  )}
                  {order.state === "CONFIRMED" && (
                    <button className="text-link" onClick={() => setCancelConfirmedTarget(order)} disabled={busyId === order.id}>
                      取消订单并申请全额退款
                    </button>
                  )}
                  {["OUTBOUND", "IN_USE", "RETURNING"].includes(order.state) && (
                    <span className="muted small">礼服已发出，不能直接取消；请使用提前归还或问题流程。</span>
                  )}
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}

      {cursor && state !== "loading" && (
        <div className="load-more">
          <button className="button secondary" onClick={() => load(filter, cursor, { append: true })} disabled={state === "more"}>
            {state === "more" ? (
              <>
                <CircleNotch size={16} className="spin" /> 正在加载…
              </>
            ) : (
              "加载更多"
            )}
          </button>
        </div>
      )}

      {cancelTarget && (
        <>
          <div className="overlay" onClick={() => (busyId ? null : setCancelTarget(null))} />
          <div className="modal" role="dialog" aria-modal="true" aria-labelledby="cancel-title">
            <div className="modal-header">
              <div>
                <h2 id="cancel-title">取消这笔申请？</h2>
                <p>
                  {cancelTarget.dress.title} · {cancelTarget.useStart} 至 {cancelTarget.useEnd}
                </p>
              </div>
              <button className="icon-button" onClick={() => setCancelTarget(null)} aria-label="关闭">
                <WarningCircle size={20} />
              </button>
            </div>
            <div className="form">
              <label>
                原因
                <select value={cancelReason} onChange={(event) => setCancelReason(event.target.value)}>
                  {CANCEL_REASONS.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              {cancelReason === "OTHER" && (
                <label>
                  补充说明（选填）
                  <input type="text" value={cancelNote} maxLength={200} onChange={(event) => setCancelNote(event.target.value)} />
                </label>
              )}
              <p className="muted small">
                {cancelTarget.state === "AWAITING_PAYMENT"
                  ? "还没支付，取消后档期立即释放，不会产生费用。"
                  : "撤回后这份申请就结束，衣主不会再看到它。"}
              </p>
              {actionError && (
                <p className="form-error" role="alert">
                  {actionError}
                </p>
              )}
              <div className="form-actions">
                <button className="button danger" onClick={() => cancelOrder(cancelTarget)} disabled={busyId === cancelTarget.id}>
                  {busyId === cancelTarget.id ? <CircleNotch size={16} className="spin" /> : null}
                  确认取消
                </button>
                <button className="button secondary" onClick={() => setCancelTarget(null)} disabled={!!busyId}>
                  先不取消
                </button>
              </div>
            </div>
          </div>
        </>
      )}

      {cancelConfirmedTarget && (
        <>
          <div className="overlay" onClick={() => (busyId ? null : setCancelConfirmedTarget(null))} />
          <div className="modal" role="dialog" aria-modal="true" aria-labelledby="cancel-confirmed-title">
            <div className="modal-header">
              <div>
                <h2 id="cancel-confirmed-title">取消已确认的订单？</h2>
                <p>
                  {cancelConfirmedTarget.dress.title} · {cancelConfirmedTarget.useStart} 至 {cancelConfirmedTarget.useEnd}
                </p>
              </div>
              <button className="icon-button" onClick={() => setCancelConfirmedTarget(null)} aria-label="关闭">
                <WarningCircle size={20} />
              </button>
            </div>
            <div className="form">
              <label>
                原因
                <select value={cancelReason} onChange={(event) => setCancelReason(event.target.value)}>
                  {CANCEL_REASONS.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <p className="muted small">
                礼服还没发出：清洗费与押金会全额原路退回，不收取消费。退款受理后状态显示处理中，渠道确认成功才算到账。
              </p>
              {actionError && (
                <p className="form-error" role="alert">
                  {actionError}
                </p>
              )}
              <div className="form-actions">
                <button className="button danger" onClick={() => cancelConfirmed(cancelConfirmedTarget)} disabled={busyId === cancelConfirmedTarget.id}>
                  {busyId === cancelConfirmedTarget.id ? <CircleNotch size={16} className="spin" /> : null}
                  确认取消并退款
                </button>
                <button className="button secondary" onClick={() => setCancelConfirmedTarget(null)} disabled={!!busyId}>
                  保留订单
                </button>
              </div>
            </div>
          </div>
        </>
      )}
    </UserShell>
  );
}

function formatDateTime(iso) {
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(iso));
}
