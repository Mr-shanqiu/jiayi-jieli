import React, { useCallback, useEffect, useState } from "react";
import { CircleNotch, ShieldCheck, WarningCircle, CheckCircle } from "@phosphor-icons/react";
import { api, ApiError } from "../api/client.js";
import { formatFen } from "../components/DressCard.jsx";

/**
 * 支付面板：把“等待你支付”的订单推进到已确认。
 *
 * 真实规则：
 * - 金额只展示服务端快照，页面不收集金额。
 * - 渠道返回“处理中”时不显示成功；需要服务端确认（回调或查询）后才算支付事实。
 * - 开发环境使用模拟渠道，页面明确标注“模拟支付”，不伪装成真实收款。
 * - 零元订单不创建渠道交易，走确认按钮。
 */
export function PaymentPanel({ order, mockMode, onChanged, compact = false }) {
  const [intent, setIntent] = useState(null);
  const [status, setStatus] = useState(null);
  const [state, setState] = useState("idle");
  const [error, setError] = useState(null);
  const [polling, setPolling] = useState(false);

  const refreshStatus = useCallback(
    async ({ quiet = false } = {}) => {
      if (!quiet) setPolling(true);
      try {
        const result = await api.paymentStatus(order.id);
        setStatus(result.data);
        if (result.data.payment?.state === "PAID") {
          setState("paid");
          onChanged?.();
        }
      } catch (err) {
        if (!quiet) setError(err instanceof ApiError ? err.message : "查询支付结果失败，请稍后再试。");
      } finally {
        if (!quiet) setPolling(false);
      }
    },
    [order.id, onChanged],
  );

  async function startPayment() {
    setError(null);
    setState("creating");
    try {
      const result = await api.createPaymentIntent(order.id, {
        expectedVersion: order.version,
        clientType: "WEB",
        returnPath: window.location.pathname,
      });
      setIntent(result.data);
      if (result.data.payment?.state === "PAID") {
        setState("paid");
        onChanged?.();
        return;
      }
      if (result.data.zeroAmount) {
        setState("zero");
        return;
      }
      setState("pending");
      // 模拟渠道：用户已经点了“模拟付款”，创建意图后直接完成付款，不让同一次意图点两次。
      if (mockMode) await payWithMock();
    } catch (err) {
      setState("idle");
      if (err instanceof ApiError && err.code === "HOLD_EXPIRED") {
        setError("档期保留已结束，系统正在确认支付结果。若这笔钱已扣，我们会原路退回。");
        await refreshStatus({ quiet: true });
      } else if (err instanceof ApiError && err.code === "VERSION_CONFLICT") {
        setError("订单刚刚有变化，请刷新页面后再试。");
        onChanged?.();
      } else {
        setError(err instanceof ApiError ? err.message : "支付请求没有成功，这笔订单没有被扣款。");
      }
    }
  }

  /** 模拟渠道的“完成付款”：内部走签名回调，与真实链路一致。 */
  async function payWithMock() {
    setError(null);
    setState("paying");
    try {
      const result = await api.mockPay(order.id);
      if (result.data?.applied || result.data?.duplicate) {
        // 付款事实已成立：立即让父级重取订单，避免面板和列表短暂不一致。
        setState("paid");
        onChanged?.();
        return;
      }
    } catch (err) {
      setState("pending");
      setError(err instanceof ApiError ? err.message : "模拟付款失败。");
      return;
    }
    setState("confirming");
    await refreshStatus({ quiet: true });
  }

  async function confirmZero() {
    setError(null);
    setState("confirming");
    try {
      await api.confirmZeroOrder(order.id, { expectedVersion: order.version, acceptedPolicyVersion: order.policyVersion });
      setState("paid");
      onChanged?.();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "确认失败，请重试。");
      setState(intent?.zeroAmount ? "zero" : "idle");
    }
  }

  // 处于“确认中”时轮询服务端；不靠页面猜测支付结果。
  useEffect(() => {
    if (state !== "confirming") return undefined;
    let active = true;
    let attempts = 0;
    const timer = setInterval(async () => {
      if (!active) return;
      attempts += 1;
      await refreshStatus({ quiet: true });
      if (attempts >= 6) {
        clearInterval(timer);
        if (active) setState("unconfirmed");
      }
    }, 2500);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [state, refreshStatus]);

  if (state === "paid" || status?.payment?.state === "PAID") {
    return (
      <div className="payment-panel done">
        <CheckCircle size={22} weight="light" />
        <div>
          <p className="form-success">支付已确认，订单进入安排寄出。</p>
          <p className="muted small">衣主会按计划时间发出礼服；寄出后可查看物流与交付安排。</p>
        </div>
      </div>
    );
  }

  return (
    <div className={`payment-panel ${compact ? "compact" : ""}`}>
      <div className="payment-amount">
        <span>本单需支付</span>
        <strong>¥{formatFen(order.amounts.totalFen)}</strong>
      </div>
      <ul className="payment-breakdown">
        <li>
          <span>清洗费上限（按实结算，多退不补）</span>
          <span>¥{formatFen(order.amounts.cleaningCapFen)}</span>
        </li>
        <li>
          <span>押金（可退）</span>
          <span>{order.amounts.depositFen > 0 ? `¥${formatFen(order.amounts.depositFen)}` : "免押金"}</span>
        </li>
      </ul>

      {mockMode && <p className="mock-payment-note">开发环境：以下为模拟支付，不会产生真实扣款。</p>}

      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {state === "unconfirmed" && (
        <p className="notice" role="status">
          暂时没能从渠道确认结果。订单仍是待支付，请不要重复付款；稍后刷新或查看订单状态。
        </p>
      )}

      <div className="payment-actions">
        {(state === "idle" || state === "pending" || state === "unconfirmed") && (
          <button className="button primary full" onClick={state === "idle" ? startPayment : payWithMock} disabled={state === "creating"}>
            {state === "creating" ? (
              <>
                <CircleNotch size={16} className="spin" /> 正在创建支付…
              </>
            ) : state === "idle" ? (
              order.amounts.totalFen === 0 ? "确认这笔零元订单" : mockMode ? "模拟付款" : "去支付"
            ) : mockMode ? (
              "模拟付款"
            ) : (
              "继续支付"
            )}
          </button>
        )}
        {state === "zero" && (
          <button className="button primary full" onClick={confirmZero}>
            确认订单（无需付款）
          </button>
        )}
        {state === "confirming" && (
          <button className="button secondary full" disabled>
            <CircleNotch size={16} className="spin" /> 正在向渠道确认…
          </button>
        )}
        {state === "paying" && (
          <button className="button secondary full" disabled>
            <CircleNotch size={16} className="spin" /> 正在付款…
          </button>
        )}
        <button className="text-link" onClick={() => refreshStatus()} disabled={polling}>
          {polling ? "正在查询…" : "查询支付结果"}
        </button>
      </div>

      {status?.payment && (
        <p className="muted small">
          渠道状态：{paymentStateLabel(status.payment.state)}
          {status.payment.provider === "mock" ? "（模拟渠道）" : ""}
          {status.note ? ` · ${status.note}` : ""}
        </p>
      )}
      <p className="payment-safe">
        <ShieldCheck size={14} /> 金额由服务端按订单快照计算；页面不会收集你的银行卡信息。
      </p>
    </div>
  );
}

function paymentStateLabel(state) {
  return (
    {
      CREATED: "已创建",
      PENDING: "等待付款",
      CLOSING: "正在关闭",
      PAID: "已付款",
      CLOSED: "已关闭",
      FAILED: "创建失败",
    }[state] ?? state
  );
}

/** 订单资金详情（退款进度等）。只显示可核实的本地事实，不预测到账时间。 */
export function OrderFunds({ orderId }) {
  const [funds, setFunds] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    let active = true;
    api
      .orderFunds(orderId)
      .then((result) => active && setFunds(result.data))
      .catch((err) => active && setError(err instanceof ApiError ? err.message : "读取资金信息失败。"));
    return () => {
      active = false;
    };
  }, [orderId]);

  if (error) return <p className="muted small">{error}</p>;
  if (!funds) return <p className="muted small">正在读取资金信息…</p>;
  if (funds.payments.length === 0 && funds.refunds.length === 0) return null;

  return (
    <div className="order-funds">
      {funds.refunds.length > 0 && (
        <ul className="refund-list">
          {funds.refunds.map((refund) => (
            <li key={refund.id}>
              <WarningCircle size={14} />
              <span>
                退款 ¥{formatFen(refund.totalFen)}：{refundStateLabel(refund.state)}
                {refund.state !== "SUCCEEDED" && "（到账前持续显示处理中）"}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function refundStateLabel(state) {
  return (
    {
      REQUESTED: "已提交，等待渠道受理",
      PROCESSING: "处理中",
      SUCCEEDED: "渠道已确认退款成功",
      FAILED: "渠道处理失败，正在跟进",
      UNKNOWN: "结果待确认，正在查询",
    }[state] ?? state
  );
}
