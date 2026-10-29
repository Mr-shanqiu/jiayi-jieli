import "dotenv/config";
import { z } from "zod";

/**
 * 启动即校验配置。缺少生产必需项时拒绝启动，绝不在生产静默回退到 mock。
 */
const envSchema = z.object({
  APP_ENV: z.enum(["development", "test", "staging", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  PUBLIC_WEB_ORIGIN: z.string().url().default("http://localhost:4173"),
  DATABASE_URL: z.string().min(1),
  TEST_DATABASE_URL: z.string().optional(),
  SMS_PROVIDER: z.enum(["mock", "live"]).default("mock"),
  SESSION_COOKIE_SECURE: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  SESSION_TOKEN_PEPPER: z.string().min(32, "SESSION_TOKEN_PEPPER 至少 32 字节"),
  PHONE_ENCRYPTION_KEY: z.string().min(1),
  PHONE_LOOKUP_HMAC_KEY: z.string().min(32, "PHONE_LOOKUP_HMAC_KEY 至少 32 字节"),
  BOOTSTRAP_STAFF_PHONE: z.string().optional(),
  BOOTSTRAP_STAFF_ROLE: z.enum(["REVIEWER", "SUPPORT", "FINANCE", "SUPER_ADMIN"]).default("SUPER_ADMIN"),
  UPLOAD_DIR: z.string().default("./var/uploads"),
});

export type AppConfig = z.infer<typeof envSchema> & {
  isProduction: boolean;
  cookieSecure: boolean;
};

function decodeKey(value: string, length: number, name: string): Buffer {
  const decoded = /^[A-Za-z0-9+/=]+$/.test(value) ? Buffer.from(value, "base64") : null;
  if (decoded && decoded.length === length) return decoded;
  const raw = Buffer.from(value, "utf8");
  if (raw.length === length) return raw;
  throw new Error(`${name} 必须提供 ${length} 字节的密钥（base64 或原始字节）`);
}

export function loadConfig(overrides: Partial<NodeJS.ProcessEnv> = {}): AppConfig {
  const env = { ...process.env, ...overrides };
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`配置校验失败：${detail}`);
  }
  const config = parsed.data;
  const isProduction = config.APP_ENV === "production";

  if (isProduction && config.SMS_PROVIDER === "mock") {
    throw new Error("production 环境禁止使用 mock 短信供应商");
  }
  if (isProduction && config.SESSION_COOKIE_SECURE !== true) {
    throw new Error("production 环境必须启用 Secure Cookie");
  }

  // 密钥在启动时解码一次，格式错误立即失败。
  decodeKey(config.PHONE_ENCRYPTION_KEY, 32, "PHONE_ENCRYPTION_KEY");
  decodeKey(config.PHONE_LOOKUP_HMAC_KEY, 32, "PHONE_LOOKUP_HMAC_KEY");

  return {
    ...config,
    isProduction,
    cookieSecure: config.SESSION_COOKIE_SECURE ?? isProduction,
  };
}

let cached: AppConfig | null = null;

export function getConfig(): AppConfig {
  if (!cached) cached = loadConfig();
  return cached;
}

export function setConfigForTesting(config: AppConfig): void {
  cached = config;
}

/** 供测试构造：使用指定数据库 URL 复制当前开发配置。 */
export function withDatabase(url: string): AppConfig {
  return { ...getConfig(), DATABASE_URL: url };
}
