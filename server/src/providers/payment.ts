import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { getConfig } from "../config.ts";

/**
 * 支付适配器。
 *
 * 设计要点（ENGINEERING 3.4 / 4.3 / G-03）：
 * - 服务端是支付事实的唯一来源；客户端 SDK 的“成功”只是提示，必须经过验签回调或主动查询。
 * - mock 只在开发/测试注册，生产环境拿到 mock 实例直接抛错，不存在“静默回落”。
 * - 业务号（merchant_reference）由我们生成且唯一；渠道交易号入库后唯一，重复回调只推进一次。
 * - 所有金额由服务端按订单快照给出，适配器不接受客户端金额。
 */

export type PaymentIntentState = "CREATED" | "PENDING" | "PAID" | "CLOSED" | "FAILED";

export interface CreateIntentInput {
  merchantReference: string;
  amountFen: number;
  currency: "CNY";
  description: string;
  /** 仅用于生成前端拉起参数，不落库到敏感字段。 */
  returnPath: string;
}

export interface CreateIntentResult {
  provider: string;
  state: PaymentIntentState;
  /** mock 环境用于“模拟付款”的控制参数；真实渠道为拉起 SDK 所需参数。 */
  clientParams: Record<string, string>;
  expiresAt: Date;
}

export interface PaymentQueryResult {
  state: "PENDING" | "PAID" | "CLOSED" | "FAILED" | "UNKNOWN";
  providerTransactionId: string | null;
  paidAt: Date | null;
  amountFen: number | null;
  currency: string | null;
  /** 渠道侧的商户号，用于和本地配置比对。 */
  merchantId: string | null;
}

export interface PaymentNotification {
  externalEventKey: string;
  signatureValid: boolean;
  merchantReference: string;
  providerTransactionId: string | null;
  amountFen: number;
  currency: string;
  occurredAt: Date;
  eventType: "PAYMENT_SUCCEEDED" | "PAYMENT_CLOSED" | "PAYMENT_FAILED" | "REFUND_SUCCEEDED" | "REFUND_FAILED";
  merchantId: string | null;
  refundReference?: string;
  refundFen?: number;
  rawDigest: string;
}

export interface RefundInput {
  merchantRefundNo: string;
  merchantReference: string;
  providerTransactionId: string | null;
  amountFen: number;
  reason: string;
}

export interface RefundResult {
  state: "PROCESSING" | "SUCCEEDED" | "FAILED" | "UNKNOWN";
  providerRefundId: string | null;
  errorCode?: string;
  retryAfterMs?: number;
  /** 渠道侧金额（对账用）；渠道未返回时为 null。 */
  amountFen?: number | null;
}

export interface PaymentProvider {
  readonly name: string;
  readonly isMock: boolean;
  createIntent(input: CreateIntentInput): Promise<CreateIntentResult>;
  queryPayment(merchantReference: string): Promise<PaymentQueryResult>;
  closePayment(merchantReference: string): Promise<{ closed: boolean; paid: boolean }>;
  refund(input: RefundInput): Promise<RefundResult>;
  queryRefund(merchantRefundNo: string): Promise<RefundResult>;
  /** 回调验签。签名不合法时返回 signatureValid=false，调用方不得推进业务状态。 */
  parseNotification(input: { headers: Record<string, string | string[] | undefined>; rawBody: string }): PaymentNotification;
}

/* ------------------------------ mock ------------------------------ */

interface MockIntent {
  merchantReference: string;
  providerTransactionId: string | null;
  amountFen: number;
  state: PaymentIntentState;
  createdAt: number;
  paidAt: Date | null;
  closedAt: number | null;
}

interface MockRefund {
  merchantRefundNo: string;
  amountFen: number;
  state: RefundResult["state"];
  providerRefundId: string | null;
}

/**
 * 开发/测试用的模拟渠道。只在 APP_ENV 非 production 时可用。
 * 支持“延迟到账”“关闭失败”“退款失败”等测试开关，但不暴露为生产路由。
 */
export class MockPaymentProvider implements PaymentProvider {
  readonly name = "mock";
  readonly isMock = true;
  private readonly intents = new Map<string, MockIntent>();
  private readonly refunds = new Map<string, MockRefund>();
  private readonly secret = process.env.MOCK_PAYMENT_SECRET ?? "mock-payment-development-only";
  private readonly merchantId = "mock-merchant";

  private assertNotProduction(): void {
    if (getConfig().isProduction) throw new Error("生产环境禁止使用 mock 支付渠道");
  }

  async createIntent(input: CreateIntentInput): Promise<CreateIntentResult> {
    this.assertNotProduction();
    const existing = this.intents.get(input.merchantReference);
    if (existing) {
      // 同一业务号重复创建：返回同一渠道单，不产生第二个可付款对象（AC-046）。
      return {
        provider: this.name,
        state: existing.state === "PAID" ? "PAID" : existing.state,
        clientParams: { mockIntentId: existing.merchantReference, mockMode: "test" },
        expiresAt: new Date(existing.createdAt + 30 * 60_000),
      };
    }
    const intent: MockIntent = {
      merchantReference: input.merchantReference,
      providerTransactionId: null,
      amountFen: input.amountFen,
      state: "PENDING",
      createdAt: Date.now(),
      paidAt: null,
      closedAt: null,
    };
    this.intents.set(input.merchantReference, intent);
    return {
      provider: this.name,
      state: "PENDING",
      clientParams: { mockIntentId: input.merchantReference, mockMode: "test" },
      expiresAt: new Date(Date.now() + 30 * 60_000),
    };
  }

  async queryPayment(merchantReference: string): Promise<PaymentQueryResult> {
    this.assertNotProduction();
    const intent = this.intents.get(merchantReference);
    if (!intent) {
      return { state: "UNKNOWN", providerTransactionId: null, paidAt: null, amountFen: null, currency: null, merchantId: null };
    }
    return {
      state: intent.state === "CREATED" ? "PENDING" : (intent.state as PaymentQueryResult["state"]),
      providerTransactionId: intent.providerTransactionId,
      paidAt: intent.paidAt,
      amountFen: intent.amountFen,
      currency: "CNY",
      merchantId: this.merchantId,
    };
  }

  async closePayment(merchantReference: string): Promise<{ closed: boolean; paid: boolean }> {
    this.assertNotProduction();
    const intent = this.intents.get(merchantReference);
    if (!intent) return { closed: true, paid: false };
    if (intent.state === "PAID") return { closed: false, paid: true };
    intent.state = "CLOSED";
    intent.closedAt = Date.now();
    return { closed: true, paid: false };
  }

  async refund(input: RefundInput): Promise<RefundResult> {
    this.assertNotProduction();
    const existing = this.refunds.get(input.merchantRefundNo);
    if (existing) return { state: existing.state, providerRefundId: existing.providerRefundId, amountFen: existing.amountFen };
    const refund: MockRefund = {
      merchantRefundNo: input.merchantRefundNo,
      amountFen: input.amountFen,
      state: "SUCCEEDED",
      providerRefundId: `mock_rf_${randomUUID()}`,
    };
    this.refunds.set(input.merchantRefundNo, refund);
    return { state: refund.state, providerRefundId: refund.providerRefundId, amountFen: refund.amountFen };
  }

  async queryRefund(merchantRefundNo: string): Promise<RefundResult> {
    this.assertNotProduction();
    const existing = this.refunds.get(merchantRefundNo);
    if (!existing) return { state: "UNKNOWN", providerRefundId: null, amountFen: null };
    return { state: existing.state, providerRefundId: existing.providerRefundId, amountFen: existing.amountFen };
  }

  /**
   * 模拟回调：用共享密钥对 `merchantReference|transactionId|amountFen|currency|eventType|eventKey` 签名。
   * 测试脚本与模拟控制接口都走同一份验签逻辑，避免“测试绕过验签”。
   */
  parseNotification(input: { headers: Record<string, string | string[] | undefined>; rawBody: string }): PaymentNotification {
    this.assertNotProduction();
    const header = input.headers["x-mock-signature"];
    const signature = Array.isArray(header) ? header[0] : header;
    const payload = JSON.parse(input.rawBody) as {
      eventKey: string;
      eventType: PaymentNotification["eventType"];
      merchantReference: string;
      providerTransactionId: string | null;
      amountFen: number;
      currency: string;
      occurredAt: string;
      refundReference?: string;
      refundFen?: number;
    };
    const canonical = [
      payload.merchantReference,
      payload.providerTransactionId ?? "",
      String(payload.amountFen),
      payload.currency,
      payload.eventType,
      payload.eventKey,
    ].join("|");
    const expected = createHmac("sha256", this.secret).update(canonical).digest("hex");
    const valid =
      typeof signature === "string" &&
      signature.length === expected.length &&
      timingSafeEqual(Buffer.from(signature), Buffer.from(expected));

    if (valid && payload.eventType === "PAYMENT_SUCCEEDED") {
      const intent = this.intents.get(payload.merchantReference);
      if (intent && intent.state !== "CLOSED") {
        intent.state = "PAID";
        intent.providerTransactionId = payload.providerTransactionId;
        intent.paidAt = new Date(payload.occurredAt);
      }
    }
    if (valid && payload.eventType === "REFUND_SUCCEEDED" && payload.refundReference) {
      const refund = this.refunds.get(payload.refundReference);
      if (refund) refund.state = "SUCCEEDED";
    }
    return {
      externalEventKey: payload.eventKey,
      signatureValid: valid,
      merchantReference: payload.merchantReference,
      providerTransactionId: payload.providerTransactionId,
      amountFen: payload.amountFen,
      currency: payload.currency,
      occurredAt: new Date(payload.occurredAt),
      eventType: payload.eventType,
      merchantId: this.merchantId,
      refundReference: payload.refundReference,
      refundFen: payload.refundFen,
      rawDigest: digestOf(input.rawBody),
    };
  }

  /** 仅测试/开发使用：生成一条合法签名的回调载荷，供测试走真实处理器。 */
  signNotification(payload: {
    eventKey: string;
    eventType: PaymentNotification["eventType"];
    merchantReference: string;
    providerTransactionId: string | null;
    amountFen: number;
    currency: string;
    occurredAt: Date;
    refundReference?: string;
    refundFen?: number;
  }): { body: string; headers: Record<string, string> } {
    this.assertNotProduction();
    const body = JSON.stringify({
      ...payload,
      occurredAt: payload.occurredAt.toISOString(),
    });
    const canonical = [
      payload.merchantReference,
      payload.providerTransactionId ?? "",
      String(payload.amountFen),
      payload.currency,
      payload.eventType,
      payload.eventKey,
    ].join("|");
    const signature = createHmac("sha256", this.secret).update(canonical).digest("hex");
    return { body, headers: { "content-type": "application/json", "x-mock-signature": signature } };
  }

  nonce(): string {
    return randomBytes(8).toString("hex");
  }
}

/* ------------------------------ live ------------------------------ */

/**
 * 真实渠道尚未签约（G-03/G-04）。这里保留接口与启动门禁：
 * 未配置时显式失败，绝不回落到 mock，也不假装收款成功。
 */
class UnconfiguredLivePaymentProvider implements PaymentProvider {
  readonly name = "live";
  readonly isMock = false;

  private fail(): never {
    throw new Error("真实支付渠道尚未配置（见上线门禁 G-03/G-04），当前不能收款");
  }
  async createIntent(): Promise<CreateIntentResult> {
    return this.fail();
  }
  async queryPayment(): Promise<PaymentQueryResult> {
    return this.fail();
  }
  async closePayment(): Promise<{ closed: boolean; paid: boolean }> {
    return this.fail();
  }
  async refund(): Promise<RefundResult> {
    return this.fail();
  }
  async queryRefund(): Promise<RefundResult> {
    return this.fail();
  }
  parseNotification(): PaymentNotification {
    return this.fail();
  }
}

/* ------------------------------ 选择 ------------------------------ */

let provider: PaymentProvider | null = null;

export function getPaymentProvider(): PaymentProvider {
  if (!provider) {
    const config = getConfig();
    if (config.isProduction) {
      // 生产环境即使配置为 mock 也不得收款：启动门禁在此显式拒绝。
      if (process.env.PAYMENT_PROVIDER === "mock") {
        throw new Error("production 环境禁止使用 mock 支付渠道");
      }
      provider = new UnconfiguredLivePaymentProvider();
    } else {
      provider = process.env.PAYMENT_PROVIDER === "live" ? new UnconfiguredLivePaymentProvider() : new MockPaymentProvider();
    }
  }
  return provider;
}

export function setPaymentProviderForTesting(next: PaymentProvider): void {
  provider = next;
}

export function digestOf(text: string): string {
  return createHmac("sha256", "payload-digest").update(text).digest("hex");
}
