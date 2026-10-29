import React, { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { CircleNotch, WarningCircle, Plus, CalendarBlank, ArrowRight } from "@phosphor-icons/react";
import { api, ApiError } from "../api/client.js";
import { UserShell } from "./UserShell.jsx";
import { formatFen } from "../components/DressCard.jsx";
import {
  CleaningPanel,
  CleaningReadyPanel,
  ContactCard,
  DispatchPanel,
  InspectPanel,
  OrderTimeline,
  ReceiveReturnPanel,
} from "../components/Fulfillment.jsx";
import { DisputePanel } from "../components/Dispute.jsx";

/**
 * 我的出借：
 * - 礼服列表：发布状态、物态、待审申请数、下一次可用日期、暂停/恢复新申请。
 * - 待审申请：可批准（原子占用完整区间）或拒绝（必须填写原因）；冲突给出完整占用区间说明。
 * - 档期封锁：临时自用等，与订单占用同一张排他检查，不能造成重叠。
 */
const PHYSICAL_LABELS = {
  READY: "可出借",
  RESERVED: "已保留",
  OUTBOUND: "寄出中",
  IN_USE: "使用中",
  RETURNING: "归还中",
  INSPECTING: "验收中",
  CLEANING: "清洗中",
};

const ORDER_STATE_LABELS = {
  REQUESTED: "等待处理",
  AWAITING_PAYMENT: "待支付",
  CONFIRMED: "已确认",
  OUTBOUND: "寄出中",
  IN_USE: "使用中",
  RETURNING: "归还中",
  INSPECTING: "验收中",
  CLEANING: "清洗结算中",
  COMPLETED: "已完成",
  REJECTED: "已拒绝",
  CANCELLED: "已取消",
  EXPIRED: "已过期",
};

export function LendingPage() {
  const [dresses, setDresses] = useState([]);
  const [dressState, setDressState] = useState("loading");
  const [dressError, setDressError] = useState(null);
  const [orders, setOrders] = useState([]);
  const [orderState, setOrderState] = useState("loading");
  const [orderError, setOrderError] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [actionNotice, setActionNotice] = useState(null);
  const [busyId, setBusyId] = useState(null);
  const [rejectTarget, setRejectTarget] = useState(null);
  /** 待删除的草稿：删除不可逆，用站内确认框而不是 window.confirm。 */
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [rejectReason, setRejectReason] = useState("");
  const [blockDress, setBlockDress] = useState(null);
  const [blocks, setBlocks] = useState([]);
  const [blockStart, setBlockStart] = useState("");
  const [blockEnd, setBlockEnd] = useState("");
  const [blockReason, setBlockReason] = useState("");
  const [fulfillmentOrders, setFulfillmentOrders] = useState([]);
  const [fulfillState, setFulfillState] = useState("loading");
  const [fulfillError, setFulfillError] = useState(null);
  const [expandedOrder, setExpandedOrder] = useState(null);

  const loadDresses = useCallback(async () => {
    setDressState("loading");
    setDressError(null);
    try {
      const result = await api.myDresses();
      setDresses(result.data.items);
      setDressState("ready");
    } catch (err) {
      setDressError(err instanceof ApiError ? err.message : "读取失败，请重试。");
      setDressState("error");
    }
  }, []);

  const loadOrders = useCallback(async (stateFilter) => {
    setOrderState("loading");
    setOrderError(null);
    try {
      const result = await api.orders({ role: "owner", state: stateFilter });
      setOrders(result.data.items);
      setOrderState("ready");
    } catch (err) {
      setOrderError(err instanceof ApiError ? err.message : "读取失败，请重试。");
      setOrderState("error");
    }
  }, []);

  /** 履约中的订单：已确认待发出、发出中、使用中、归还中、验收中、清洗中。
   *  已完成的订单可能仍有未结争议（AC-095），只在有争议时保留在列表里。 */
  const loadFulfillment = useCallback(async () => {
    setFulfillState("loading");
    setFulfillError(null);
    try {
      const states = ["CONFIRMED", "OUTBOUND", "IN_USE", "RETURNING", "INSPECTING", "CLEANING"];
      const pages = await Promise.all(states.map((state) => api.orders({ role: "owner", state, limit: 20 })));
      const active = pages.flatMap((page) => page.data.items);
      const completed = await api.orders({ role: "owner", state: "COMPLETED", limit: 10 });
      const withDisputes = await Promise.all(
        completed.data.items.map(async (order) => {
          try {
            const result = await api.orderDispute(order.id);
            const dispute = result.data.dispute;
            return dispute && !["RESOLVED"].includes(dispute.state) ? order : null;
          } catch {
            return null;
          }
        }),
      );
      setFulfillmentOrders([...active, ...withDisputes.filter(Boolean)]);
      setFulfillState("ready");
    } catch (err) {
      setFulfillError(err instanceof ApiError ? err.message : "读取履约订单失败。");
      setFulfillState("error");
    }
  }, []);

  useEffect(() => {
    loadDresses();
    loadOrders("REQUESTED");
    loadFulfillment();
  }, [loadDresses, loadOrders, loadFulfillment]);

  async function toggleAccepting(dress) {
    setBusyId(dress.id);
    setActionError(null);
    setActionNotice(null);
    try {
      await api.setPublication(dress.id, { expectedVersion: dress.version, acceptingRequests: !dress.acceptingRequests });
      setActionNotice(dress.acceptingRequests ? "已暂停新申请；已有申请仍可处理。" : "已恢复开放申请。");
      await loadDresses();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : "操作失败，请重试。");
      if (err instanceof ApiError && err.code === "VERSION_CONFLICT") await loadDresses();
    } finally {
      setBusyId(null);
    }
  }

  /** 删除从未发布过的草稿（服务端只允许无审核版本、无订单的记录）。 */
  async function removeDraft(dress) {
    setBusyId(dress.id);
    setActionError(null);
    setActionNotice(null);
    try {
      await api.deleteDress(dress.id);
      setActionNotice("草稿已删除。");
      setDeleteTarget(null);
      await loadDresses();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : "删除失败，请重试。");
    } finally {
      setBusyId(null);
    }
  }

  async function approve(order) {
    setBusyId(order.id);
    setActionError(null);
    setActionNotice(null);
    try {
      await api.approveOrder(order.id, order.version);
      setActionNotice(`已同意 ${order.dress.title} 的申请，档期已为该借用者保留 24 小时等待支付。`);
      await Promise.all([loadOrders("REQUESTED"), loadDresses()]);
    } catch (err) {
      handleOrderError(err);
      await Promise.all([loadOrders("REQUESTED"), loadDresses()]);
    } finally {
      setBusyId(null);
    }
  }

  async function reject(order) {
    if (rejectReason.trim().length < 5) {
      setActionError("请填写至少 5 个字的拒绝原因，借用者会看到这段说明。");
      return;
    }
    setBusyId(order.id);
    setActionError(null);
    try {
      await api.rejectOrder(order.id, order.version, rejectReason.trim());
      setRejectTarget(null);
      setRejectReason("");
      setActionNotice("已拒绝这份申请，原因会显示给借用者。");
      await Promise.all([loadOrders("REQUESTED"), loadDresses()]);
    } catch (err) {
      handleOrderError(err);
      await Promise.all([loadOrders("REQUESTED"), loadDresses()]);
    } finally {
      setBusyId(null);
    }
  }

  /** 履约操作完成后刷新列表；没有成功提示时保持安静（错误由表单自己显示）。 */
  async function afterFulfillment(message) {
    if (message) setActionNotice(message);
    await Promise.all([loadFulfillment(), loadOrders("REQUESTED"), loadDresses()]);
  }

  function handleOrderError(err) {    if (err instanceof ApiError && err.code === "AVAILABILITY_CONFLICT") {
      setActionError(`${err.message} 可以到「档期」里查看冲突区间，或拒绝这份申请。`);
    } else if (err instanceof ApiError && err.code === "VERSION_CONFLICT") {
      setActionError("这份申请刚刚有变化，已刷新，请确认后再操作。");
    } else if (err instanceof ApiError && err.code === "ORDER_STATE_CONFLICT") {
      setActionError(err.message);
    } else {
      setActionError(err instanceof ApiError ? err.message : "操作失败，请重试。");
    }
  }

  async function openBlocks(dress) {
    setBlockDress(dress);
    setBlockStart("");
    setBlockEnd("");
    setBlockReason("");
    setBlocks([]);
    try {
      const result = await api.dressBlocks(dress.id);
      setBlocks(result.data.items);
    } catch {
      setBlocks([]);
    }
  }

  async function addBlock(event) {
    event.preventDefault();
    if (!blockDress) return;
    setBusyId(blockDress.id);
    setActionError(null);
    try {
      await api.addBlock(blockDress.id, {
        startDate: blockStart,
        endDateExclusive: blockEnd,
        // 服务端要求说明原因；未填写时用中性说明，不用空白理由占位。
        reason: blockReason.trim() || "衣主安排",
      });
      const result = await api.dressBlocks(blockDress.id);
      setBlocks(result.data.items);
      setBlockStart("");
      setBlockEnd("");
      setBlockReason("");
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : "封锁失败，请重试。");
    } finally {
      setBusyId(null);
    }
  }

  async function removeBlock(blockId) {
    if (!blockDress) return;
    setBusyId(blockDress.id);
    setActionError(null);
    try {
      await api.removeBlock(blockDress.id, blockId);
      const result = await api.dressBlocks(blockDress.id);
      setBlocks(result.data.items);
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : "解除失败，请重试。");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <UserShell
      title="我的出借"
      subtitle="处理借用申请、管理档期。所有批准都会重新核对完整占用区间（含寄出与清洗）。"
      wide
    >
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

      <section className="me-section">
        <div className="section-heading compact">
          <h2>待处理申请</h2>
          <button className="text-link" onClick={() => loadOrders("REQUESTED")}>
            刷新
          </button>
        </div>
        {orderState === "loading" && <p className="muted">正在读取申请…</p>}
        {orderState === "error" && (
          <div className="state-block" role="alert">
            <p className="form-error">{orderError}</p>
            <button className="button secondary" onClick={() => loadOrders("REQUESTED")}>
              重试
            </button>
          </div>
        )}
        {orderState === "ready" && orders.length === 0 && (
          <div className="empty-inline compact">
            <p>现在没有待处理的申请。</p>
            <p className="muted">礼服开放申请后，新的申请会出现在这里，并需要在 48 小时内处理。</p>
          </div>
        )}
        {orders.length > 0 && (
          <ul className="order-list">
            {orders.map((order) => (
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
                    <span className="order-state state-requested">{ORDER_STATE_LABELS[order.state] ?? order.state}</span>
                  </div>
                  <p className="muted small">
                    申请号 {order.orderNo} · 使用 {order.useStart} 至 {order.useEnd} · {formatDateTime(order.reviewExpiresAt)} 截止
                  </p>
                  <p className="muted small">
                    完整占用区间 {order.schedule.occupiedStart} 至 {order.schedule.occupiedEndExclusive}（{order.schedule.dispatchBy} 发出）
                  </p>
                  {order.applicationText && <blockquote className="order-text">{order.applicationText}</blockquote>}
                  <p className="muted small">
                    清洗费上限 ¥{formatFen(order.amounts.cleaningCapFen)} · 押金 ¥{formatFen(order.amounts.depositFen)} · 合计 ¥
                    {formatFen(order.amounts.totalFen)}
                  </p>
                  <div className="order-actions">
                    <button className="button primary small-button" onClick={() => approve(order)} disabled={busyId === order.id}>
                      {busyId === order.id ? <CircleNotch size={16} className="spin" /> : null}
                      同意并保留档期
                    </button>
                    <button className="button secondary small-button" onClick={() => setRejectTarget(order)} disabled={busyId === order.id}>
                      拒绝
                    </button>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="me-section">
        <div className="section-heading compact">
          <h2>履约中的订单</h2>
          <button className="text-link" onClick={loadFulfillment}>
            刷新
          </button>
        </div>
        {fulfillState === "loading" && <p className="muted">正在读取履约订单…</p>}
        {fulfillState === "error" && (
          <div className="state-block" role="alert">
            <p className="form-error">{fulfillError}</p>
            <button className="button secondary" onClick={loadFulfillment}>
              重试
            </button>
          </div>
        )}
        {fulfillState === "ready" && fulfillmentOrders.length === 0 && (
          <div className="empty-inline compact">
            <p>现在没有需要履约的订单。</p>
            <p className="muted">借用者付款后，订单会出现在这里：待发出 → 已发出 → 使用中 → 收回 → 验收 → 清洗。</p>
          </div>
        )}
        {fulfillmentOrders.length > 0 && (
          <ul className="order-list">
            {fulfillmentOrders.map((order) => (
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
                      {ORDER_STATE_LABELS[order.state] ?? order.state}
                    </span>
                  </div>
                  <p className="muted small">
                    订单 {order.orderNo} · 使用 {order.useStart} 至 {order.useEnd}
                  </p>
                  <p className="muted small">
                    清洗费上限 ¥{formatFen(order.amounts.cleaningCapFen)} · 押金 ¥{formatFen(order.amounts.depositFen)}
                  </p>
                  <p className="order-next">{order.nextAction}</p>
                  <ContactCard orderId={order.id} canView />
                  <div className="fulfill-block">
                    <button className="text-link" onClick={() => setExpandedOrder(expandedOrder === order.id ? null : order.id)}>
                      {expandedOrder === order.id ? "收起履约操作" : "查看履约操作与进度"}
                    </button>
                    {expandedOrder === order.id && (
                      <>
                        <OrderTimeline orderId={order.id} />
                        {order.state === "CONFIRMED" && (
                          <DispatchPanel order={order} onDone={(message) => afterFulfillment(message)} />
                        )}
                        {order.state === "RETURNING" && (
                          <ReceiveReturnPanel order={order} onDone={(message) => afterFulfillment(message)} />
                        )}
                        {order.state === "INSPECTING" && (
                          <InspectPanel order={order} onDone={(message) => afterFulfillment(message)} />
                        )}
                        {order.state === "CLEANING" && (
                          <>
                            <CleaningPanel order={order} onDone={(message) => afterFulfillment(message)} />
                            <CleaningReadyPanel order={order} onDone={(message) => afterFulfillment(message)} />
                          </>
                        )}
                        {order.state === "OUTBOUND" && (
                          <p className="muted small">
                            礼服已发出，等待借用者确认收到。对方确认前订单不会进入使用中，也不会开始任何计时。
                          </p>
                        )}
                        {order.state === "IN_USE" && (
                          <p className="muted small">
                            借用者正在使用。预计归还 {order.schedule.expectedReturnAt}，最晚寄回 {order.schedule.returnShipBy}。
                          </p>
                        )}
                        <DisputePanel
                          orderId={order.id}
                          role="OWNER"
                          canOpen={["OUTBOUND", "IN_USE", "RETURNING", "INSPECTING", "CLEANING", "COMPLETED"].includes(order.state)}
                          refreshKey={order.version}
                          onChanged={() => afterFulfillment(null)}
                        />
                      </>
                    )}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="me-section">
        <div className="section-heading compact">
          <h2>我的礼服</h2>
          <Link className="text-link" to="/lend/new">
            <Plus size={14} /> 发布新礼服
          </Link>
        </div>
        {dressState === "loading" && <p className="muted">正在读取礼服…</p>}
        {dressState === "error" && (
          <div className="state-block" role="alert">
            <p className="form-error">{dressError}</p>
            <button className="button secondary" onClick={loadDresses}>
              重试
            </button>
          </div>
        )}
        {dressState === "ready" && dresses.length === 0 && (
          <div className="empty-inline">
            <p>还没有发布礼服。</p>
            <p className="muted">发布需要经过资料填写、审核与开放申请；审核通过前不会出现在目录里。</p>
            <Link className="button secondary" to="/lend/new">
              开始发布
            </Link>
          </div>
        )}
        {dresses.length > 0 && (
          <ul className="lending-list">
            {dresses.map((dress) => (
              <li key={dress.id}>
                <div className="lending-info">
                  <h3>{dress.title ?? "未命名礼服"}</h3>
                  <p className="muted small">
                    {labelForDress(dress)}
                    {dress.archivedAt ? " · 已归档" : dress.acceptingRequests ? " · 开放申请" : " · 已暂停新申请"}
                  </p>
                  <p className="muted small">
                    待处理申请 {dress.pendingRequests}
                    {dress.nextAvailableDate ? ` · 下次可用 ${dress.nextAvailableDate}` : " · 当前无占用"}
                  </p>
                  {dress.draftState === "REJECTED" && dress.draftReason && (
                    <p className="notice" role="status">
                      上一版被退回：{dress.draftReason}。修改后可以重新送审。
                    </p>
                  )}
                </div>
                <div className="lending-actions">
                  {dress.published && (
                    <>
                      <button className="text-link" onClick={() => toggleAccepting(dress)} disabled={busyId === dress.id}>
                        {dress.acceptingRequests ? "暂停新申请" : "恢复开放"}
                      </button>
                      <button className="text-link" onClick={() => openBlocks(dress)}>
                        <CalendarBlank size={14} /> 档期
                      </button>
                      <Link className="text-link" to={`/dresses/${dress.id}`}>
                        查看公开页 <ArrowRight size={14} />
                      </Link>
                    </>
                  )}
                  {!dress.published && dress.draftRevisionId && (
                    <>
                      {dress.draftState === "DRAFT" || dress.draftState === "REJECTED" ? (
                        <>
                          <Link className="text-link" to={`/lend/${dress.id}/edit`}>
                            {dress.draftState === "REJECTED" ? "修改并重新送审" : "继续填写"} <ArrowRight size={14} />
                          </Link>
                          <button
                            className="text-link"
                            onClick={() => setDeleteTarget(dress)}
                            disabled={busyId === dress.id}
                          >
                            删除草稿
                          </button>
                        </>
                      ) : (
                        <span className="muted small">审核中，通过后需要手动开放申请</span>
                      )}
                    </>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      {deleteTarget && (
        <>
          <div className="overlay" onClick={() => (busyId ? null : setDeleteTarget(null))} />
          <div className="modal" role="dialog" aria-modal="true" aria-labelledby="delete-title">
            <div className="modal-header">
              <div>
                <h2 id="delete-title">删除草稿</h2>
                <p>「{deleteTarget.title || "未命名礼服"}」</p>
              </div>
              <button className="icon-button" onClick={() => setDeleteTarget(null)} aria-label="关闭">
                <WarningCircle size={20} />
              </button>
            </div>
            <div className="form">
              <p className="muted small">
                删除后不能恢复，这份草稿里填的内容和已上传的照片都不会再出现在你的列表里。只是暂时不发布的话，可以留着草稿以后继续填。
              </p>
              {actionError && (
                <p className="form-error" role="alert">
                  {actionError}
                </p>
              )}
              <div className="form-actions">
                <button
                  className="button danger"
                  onClick={() => removeDraft(deleteTarget)}
                  disabled={busyId === deleteTarget.id}
                >
                  {busyId === deleteTarget.id ? <CircleNotch size={16} className="spin" /> : null}确认删除
                </button>
                <button className="button secondary" onClick={() => setDeleteTarget(null)} disabled={!!busyId}>
                  取消
                </button>
              </div>
            </div>
          </div>
        </>
      )}

      {rejectTarget && (
        <>
          <div className="overlay" onClick={() => (busyId ? null : setRejectTarget(null))} />
          <div className="modal" role="dialog" aria-modal="true" aria-labelledby="reject-title">
            <div className="modal-header">
              <div>
                <h2 id="reject-title">拒绝这份申请</h2>
                <p>
                  {rejectTarget.dress.title} · {rejectTarget.useStart} 至 {rejectTarget.useEnd}
                </p>
              </div>
              <button className="icon-button" onClick={() => setRejectTarget(null)} aria-label="关闭">
                <WarningCircle size={20} />
              </button>
            </div>
            <div className="form">
              <label>
                原因（借用者会看到）
                <textarea
                  rows={4}
                  maxLength={200}
                  placeholder="例如：这段时间我已经答应给别人了。"
                  value={rejectReason}
                  onChange={(event) => setRejectReason(event.target.value)}
                />
                <span className="muted small">{rejectReason.trim().length} / 200 字，至少 5 字。</span>
              </label>
              {actionError && (
                <p className="form-error" role="alert">
                  {actionError}
                </p>
              )}
              <div className="form-actions">
                <button className="button danger" onClick={() => reject(rejectTarget)} disabled={busyId === rejectTarget.id}>
                  确认拒绝
                </button>
                <button className="button secondary" onClick={() => setRejectTarget(null)} disabled={!!busyId}>
                  返回
                </button>
              </div>
            </div>
          </div>
        </>
      )}

      {blockDress && (
        <>
          <div className="overlay" onClick={() => setBlockDress(null)} />
          <div className="modal" role="dialog" aria-modal="true" aria-labelledby="block-title">
            <div className="modal-header">
              <div>
                <h2 id="block-title">档期封锁 · {blockDress.title}</h2>
                <p>用于临时自用等。封锁区间不能与已有订单的完整占用区间重叠。</p>
              </div>
              <button className="icon-button" onClick={() => setBlockDress(null)} aria-label="关闭">
                <WarningCircle size={20} />
              </button>
            </div>
            <div className="form">
              {blocks.length > 0 ? (
                <ul className="block-list">
                  {blocks.map((block) => (
                    <li key={block.id}>
                      <span>
                        {block.startDate} 至 {addDays(block.endDateExclusive, -1)}
                        {block.reason ? ` · ${block.reason}` : ""}
                      </span>
                      <button className="text-link" onClick={() => removeBlock(block.id)} disabled={busyId === blockDress.id}>
                        解除
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="muted small">当前没有封锁区间。</p>
              )}
              <div className="form-grid">
                <label>
                  开始日期
                  <input type="date" value={blockStart} onChange={(event) => setBlockStart(event.target.value)} />
                </label>
                <label>
                  结束日期（不含）
                  <input type="date" value={blockEnd} min={blockStart || undefined} onChange={(event) => setBlockEnd(event.target.value)} />
                </label>
              </div>
              <label>
                原因（选填）
                <input type="text" maxLength={80} value={blockReason} onChange={(event) => setBlockReason(event.target.value)} />
              </label>
              <p className="muted small">
                这里填的是礼服不能离开你的日期范围；订单的实际占用还会包含寄出前 7 天与收回后清洗时间。
              </p>
              {actionError && (
                <p className="form-error" role="alert">
                  {actionError}
                </p>
              )}
              <div className="form-actions">
                <button className="button primary" onClick={addBlock} disabled={busyId === blockDress.id || !blockStart || !blockEnd}>
                  添加封锁
                </button>
                <button className="button secondary" onClick={() => setBlockDress(null)}>
                  关闭
                </button>
              </div>
            </div>
          </div>
        </>
      )}
    </UserShell>
  );
}

function labelForDress(dress) {
  const physical = PHYSICAL_LABELS[dress.physicalState] ?? dress.physicalState;
  if (dress.archivedAt) return "已归档";
  if (!dress.approvedRevisionId) return "未发布";
  return physical;
}

function addDays(dateString, days) {
  const date = new Date(`${dateString}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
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
