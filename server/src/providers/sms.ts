import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { getConfig } from "../config.ts";

/**
 * 短信适配器。生产只能使用真实供应商；开发/测试使用 mock，
 * 验证码只写入本机受控文件（var/mock-sms.log）与内存 outbox，不出现在 API 响应或普通日志中。
 */
export interface SmsProvider {
  readonly name: "mock" | "live";
  sendOtp(input: { phone: string; code: string; purpose: string; challengeId: string }): Promise<{ delivered: boolean }>;
}

export class MockSmsProvider implements SmsProvider {
  readonly name = "mock" as const;
  /** 测试专用：按挑战 ID 读取最近下发的验证码。生产模块不导出该实例。 */
  readonly outbox = new Map<string, { phone: string; code: string; sentAt: number }>();

  async sendOtp(input: { phone: string; code: string; purpose: string; challengeId: string }): Promise<{ delivered: boolean }> {
    const config = getConfig();
    if (config.isProduction) throw new Error("生产环境禁止使用 mock 短信");
    this.outbox.set(input.challengeId, { phone: input.phone, code: input.code, sentAt: Date.now() });
    if (config.APP_ENV === "development") {
      const dir = path.join(process.cwd(), "var");
      mkdirSync(dir, { recursive: true });
      appendFileSync(
        path.join(dir, "mock-sms.log"),
        `${new Date().toISOString()}\t${input.purpose}\t${input.phone}\t${input.code}\n`,
        "utf8",
      );
    }
    return { delivered: true };
  }
}

/** 真实供应商接入前显式失败，不允许静默降级。 */
class UnconfiguredLiveSmsProvider implements SmsProvider {
  readonly name = "live" as const;
  async sendOtp(): Promise<{ delivered: boolean }> {
    throw new Error("真实短信供应商尚未配置（见上线门禁 G-05）");
  }
}

let provider: SmsProvider | null = null;

export function getSmsProvider(): SmsProvider {
  if (!provider) {
    provider = getConfig().SMS_PROVIDER === "mock" ? new MockSmsProvider() : new UnconfiguredLiveSmsProvider();
  }
  return provider;
}

export function setSmsProviderForTesting(next: SmsProvider): void {
  provider = next;
}

export function mockSmsOutbox(): MockSmsProvider["outbox"] | null {
  const current = getSmsProvider();
  return current instanceof MockSmsProvider ? current.outbox : null;
}
