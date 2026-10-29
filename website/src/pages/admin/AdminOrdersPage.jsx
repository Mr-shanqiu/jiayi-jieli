import React, { useState } from "react";
import { MagnifyingGlass, Phone, PaperPlaneTilt } from "@phosphor-icons/react";
import { api, ApiError } from "../../api/client.js";
import { PhotoPicker } from "../../components/Fulfillment.jsx";
import { useAdmin } from "./AdminLayout.jsx";
import {
  Badge,
  DataTable,
  Empty,
  ErrorNote,
  Loading,
  Modal,
  Notice,
  RefreshButton,
  StateBadge,
  TwoStepButton,
  formatFen,
  formatDateTime,
  useAsync,
} from "./shared.jsx";

const ORDER_STATES = ["", "REQUESTED", "AWAITING_PAYMENT", "CONFIRMED", "OUTBOUND", "IN_USE", "RETURNING", "INSPECTING", "CLEANING", "COMPLETED", "CANCELLED", "REJECTED", "EXPIRED"];

/**
 * 运营订单查询：
 * - 列表：单号前缀 / 手机号精确（写审计）；手机号一律脱敏展示。
 * - 详情：按角色过滤的字段；联系方式必须填理由并单独核验（敏感读取留痕）。
 * - SUPPORT 可基于证据核验交接（发出/退回），推进订单并关闭逾期案件。
 */
export function AdminOrdersPage() {
  const { roles } = useAdmin();
  const [keyword, setKeyword] = useState("");
  const [state, setState] = useState("");
  const [query, setQuery] = useState({});
  const [openId, setOpenId] = useState(null);

  const list = useAsync(() => api.adminOrders(query), [JSON.stringify(query)]);

  function search(event) {
    event?.preventDefault();
    const trimmed = keyword.trim();
    const next = { state: state || undefined };
    if (/^1\d{10}$/.test(trimmed)) next.phone = trimmed;
    else if (trimmed) next.q = trimmed;
    setQuery(next);
  }

  return (
    <section className="adm-page">
      <header className="adm-page-head">
        <div>
          <h1>订单查询</h1>
          <p className="muted">完整手机号查询会写入敏感审计；详情页默认脱敏，核验联系方式需填写理由。</p>
        </div>
        <RefreshButton onClick={list.reload} busy={list.loading} />
      </header>

      <form className="adm-searchbar" onSubmit={search}>
        <label className="adm-search">
          <MagnifyingGlass size={15} />
          <input
            placeholder="输入订单号前缀或 11 位手机号"
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
          />
        </label>
        <select className="adm-input" value={state} onChange={(event) => setState(event.target.value)}>
          {ORDER_STATES.map((value) => (
            <option key={value} value={value}>
              {value === "" ? "全部状态" : value}
            </option>
          ))}
        </select>
        <button type="submit" className="adm-btn primary">
          查询
        </button>
      </form>

      <ErrorNote error={list.error} onRetry={list.reload} />
      {list.loading && !list.data && <Loading />}

      {list.data && (
        list.data.data.length === 0 ? (
          <Empty>没有符合条件的订单。</Empty>
        ) : (
          <DataTable head={["订单号", "状态", "礼服", "借用人 / 衣主", "使用档期", "总额", "申请时间", ""]}>
            {list.data.data.map((order) => (
              <tr key={order.id}>
                <td className="mono">{order.orderNo}</td>
                <td>
                  <StateBadge state={order.state} />
                </td>
                <td className="muted small">{order.dressTitle ?? "—"}</td>
                <td>
                  {order.borrower.nickname} <span className="muted">/</span> {order.owner.nickname}
                </td>
                <td className="small">
                  {order.useStart} → {order.useEnd}
                </td>
                <td>{formatFen(order.totalFen)}</td>
                <td className="small muted">{formatDateTime(order.createdAt)}</td>
                <td>
                  <button type="button" className="adm-btn small" onClick={() => setOpenId(order.id)}>
                    详情
                  </button>
                </td>
              </tr>
            ))}
          </DataTable>
        )
      )}

      {openId && <OrderDetailModal orderId={openId} onClose={() => setOpenId(null)} roles={roles} />}
    </section>
  );
}

function OrderDetailModal({ orderId, onClose }) {
  const detail = useAsync(() => api.adminOrder(orderId), [orderId]);
  const [contact, setContact] = useState(null);
  const [contactReason, setContactReason] = useState("");
  const [contactBusy, setContactBusy] = useState(false);
  const [contactError, setContactError] = useState(null);
  const [handover, setHandover] = useState({ direction: "RETURN", evidenceIds: [], reason: "" });
  const [handoverBusy, setHandoverBusy] = useState(false);
  const [handoverError, setHandoverError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [retryBusy, setRetryBusy] = useState(null);

  const data = detail.data?.data;
  const order = data?.order;
  const actions = data?.staffActions ?? {};

  async function revealContact() {
    setContactBusy(true);
    setContactError(null);
    try {
      const result = await api.adminOrderContact(orderId, contactReason.trim());
      setContact(result.data);
      setContactReason("");
    } catch (err) {
      setContactError(err);
    } finally {
      setContactBusy(false);
    }
  }

  async function submitHandover() {
    setHandoverBusy(true);
    setHandoverError(null);
    try {
      const result = await api.adminVerifyHandover(orderId, {
        direction: handover.direction,
        evidenceIds: handover.evidenceIds,
        reason: handover.reason.trim(),
      });
      setNotice(`交接核验完成：订单进入 ${result.data.state}。`);
      setHandover({ direction: handover.direction, evidenceIds: [], reason: "" });
      detail.reload();
    } catch (err) {
      setHandoverError(err);
    } finally {
      setHandoverBusy(false);
    }
  }

  async function retryRefund(refundId) {
    setRetryBusy(refundId);
    setNotice(null);
    try {
      const result = await api.adminRetryRefund(refundId, { reason: "运营台人工重试（同一业务单号）" });
      setNotice(`退款重试完成：${result.data.state}`);
      detail.reload();
    } catch (err) {
      setNotice(err instanceof ApiError ? `退款重试失败：${err.message}` : "退款重试失败。");
    } finally {
      setRetryBusy(null);
    }
  }

  return (
    <Modal title={order ? `订单 ${order.orderNo}` : "订单详情"} subtitle="详情字段按角色过滤；敏感读取全部留痕。" onClose={onClose} wide>
      <ErrorNote error={detail.error} onRetry={detail.reload} />
      {!data && detail.loading && <Loading />}
      {data && (
        <div className="adm-detail">
          <Notice>{notice}</Notice>

          <div className="adm-detail-grid">
            <section>
              <h3>状态与档期</h3>
              <dl className="adm-facts">
                <div>
                  <dt>状态</dt>
                  <dd>
                    <StateBadge state={order.state} />
                  </dd>
                </div>
                <div>
                  <dt>礼服</dt>
                  <dd>{order.dressSnapshot?.title ?? "—"}</dd>
                </div>
                <div>
                  <dt>规则版本</dt>
                  <dd className="mono small">{order.policySnapshot?.policyVersion ?? "—"}</dd>
                </div>
                <div>
                  <dt>使用档期</dt>
                  <dd>
                    {order.useStart} → {order.useEnd}
                  </dd>
                </div>
                <div>
                  <dt>发出 / 收回期限</dt>
                  <dd className="small">
                    {order.schedule?.dispatchBy ?? "—"} / {order.schedule?.expectedReturnAt ?? "—"}
                  </dd>
                </div>
                <div>
                  <dt>总额</dt>
                  <dd>{formatFen(order.quote?.totalFen)}</dd>
                </div>
              </dl>
            </section>

            <section>
              <h3>参与人</h3>
              <dl className="adm-facts">
                <div>
                  <dt>借用人</dt>
                  <dd>
                    {data.participants.borrower.nickname} · <span className="mono">{data.participants.borrower.phoneMasked}</span>
                  </dd>
                </div>
                <div>
                  <dt>衣主</dt>
                  <dd>
                    {data.participants.owner.nickname} · <span className="mono">{data.participants.owner.phoneMasked}</span>
                  </dd>
                </div>
              </dl>
              {actions.canRevealContact && (
                <div className="adm-block">
                  <p className="muted small">完整交付信息仅在客服核验场景下可读，读取会记录敏感审计。</p>
                  {contact ? (
                    <dl className="adm-facts">
                      <div>
                        <dt>交付方式</dt>
                        <dd>{contact.delivery?.mode ?? "—"}</dd>
                      </div>
                      <div>
                        <dt>同城点位</dt>
                        <dd>{contact.delivery?.meetupArea ?? "—"}</dd>
                      </div>
                      <div>
                        <dt>收件人</dt>
                        <dd>
                          {contact.delivery?.recipientName ?? "—"} · {contact.delivery?.recipientPhoneMasked ?? contact.delivery?.recipientPhone ?? "—"}
                        </dd>
                      </div>
                      <div>
                        <dt>地址</dt>
                        <dd>{contact.delivery?.addressText ?? "—"}</dd>
                      </div>
                    </dl>
                  ) : (
                    <div className="adm-inline">
                      <input
                        className="adm-input"
                        placeholder="核验理由（≥5 字，将写入审计）"
                        value={contactReason}
                        onChange={(event) => setContactReason(event.target.value)}
                      />
                      <button
                        type="button"
                        className="adm-btn"
                        onClick={revealContact}
                        disabled={contactBusy || contactReason.trim().length < 5}
                      >
                        <Phone size={14} /> 核验联系方式
                      </button>
                    </div>
                  )}
                  <ErrorNote error={contactError} />
                </div>
              )}
            </section>

            <section>
              <h3>资金</h3>
              {data.finance.visibleToFinance ? (
                <>
                  <h4>支付</h4>
                  {data.finance.payments.length === 0 ? (
                    <Empty>无支付记录</Empty>
                  ) : (
                    <DataTable head={["状态", "金额", "渠道参考", ""]}>
                      {data.finance.payments.map((payment) => (
                        <tr key={payment.id}>
                          <td>
                            <StateBadge state={payment.state} />
                          </td>
                          <td>{formatFen(payment.amountFen)}</td>
                          <td className="mono small">{payment.providerReference ?? "—"}</td>
                          <td />
                        </tr>
                      ))}
                    </DataTable>
                  )}
                  <h4>退款</h4>
                  {data.finance.refunds.length === 0 ? (
                    <Empty>无退款记录</Empty>
                  ) : (
                    <DataTable head={["状态", "金额", "原因", "重试"]}>
                      {data.finance.refunds.map((refund) => (
                        <tr key={refund.id}>
                          <td>
                            <StateBadge state={refund.state} />
                          </td>
                          <td>{formatFen(refund.totalFen)}</td>
                          <td className="small muted">{refund.reasonCode}</td>
                          <td>
                            {actions.canRetryRefund && ["FAILED", "UNKNOWN", "PROCESSING"].includes(refund.state) && (
                              <TwoStepButton
                                small
                                label="重试"
                                confirmLabel="确认重试？"
                                disabled={retryBusy === refund.id}
                                onConfirm={() => retryRefund(refund.id)}
                              />
                            )}
                          </td>
                        </tr>
                      ))}
                    </DataTable>
                  )}
                  <h4>结算</h4>
                  {data.finance.settlements.length === 0 ? (
                    <Empty>无结算单</Empty>
                  ) : (
                    <DataTable head={["类型", "状态", "金额"]}>
                      {data.finance.settlements.map((settlement) => (
                        <tr key={settlement.id}>
                          <td className="small">{settlement.type}</td>
                          <td>
                            <StateBadge state={settlement.state} />
                          </td>
                          <td>{formatFen(settlement.amountFen)}</td>
                        </tr>
                      ))}
                    </DataTable>
                  )}
                </>
              ) : (
                <p className="muted small">资金明细只对财务角色可见。</p>
              )}
            </section>

            <section>
              <h3>案件与争议</h3>
              {data.cases.length === 0 && !data.dispute ? (
                <Empty>无进行中的案件</Empty>
              ) : (
                <ul className="adm-mini-list">
                  {data.cases.map((item) => (
                    <li key={item.id}>
                      <Badge tone={item.priority <= 10 ? "danger" : "warn"}>{item.type}</Badge> {item.state}
                    </li>
                  ))}
                  {data.dispute && (
                    <li>
                      <Badge tone="warn">争议 {data.dispute.state}</Badge>
                    </li>
                  )}
                </ul>
              )}
            </section>

            {actions.canVerifyHandover && (
              <section className="wide">
                <h3>
                  <PaperPlaneTilt size={16} /> 客服核验交接（人工）
                </h3>
                <p className="muted small">
                  用于发出/退回双方未及时确认的例外场景。必须附核验证据并写明依据；核验会推进订单并关闭对应的逾期案件。
                </p>
                <div className="adm-form-row">
                  <label>
                    方向
                    <select
                      className="adm-input"
                      value={handover.direction}
                      onChange={(event) => setHandover((current) => ({ ...current, direction: event.target.value }))}
                    >
                      <option value="OUTBOUND">发出（等待借用人确认）</option>
                      <option value="RETURN">退回（等待衣主确认）</option>
                    </select>
                  </label>
                </div>
                <PhotoPicker
                  value={handover.evidenceIds}
                  onChange={(ids) => setHandover((current) => ({ ...current, evidenceIds: ids }))}
                  min={1}
                  label="核验证据照片"
                  hint="例如：承运签收记录、与用户的沟通截图、实物照片。"
                />
                <label className="adm-textarea">
                  核验依据
                  <textarea
                    rows={2}
                    className="adm-input"
                    placeholder="说明证据来源与判断依据（≥5 字）"
                    value={handover.reason}
                    onChange={(event) => setHandover((current) => ({ ...current, reason: event.target.value }))}
                  />
                </label>
                <ErrorNote error={handoverError} />
                <TwoStepButton
                  label="提交核验"
                  confirmLabel="确认按现有证据推进订单？"
                  disabled={handoverBusy || handover.evidenceIds.length < 1 || handover.reason.trim().length < 5}
                  onConfirm={submitHandover}
                />
              </section>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}
