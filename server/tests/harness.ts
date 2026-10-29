import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomInt } from "node:crypto";
import { loadConfig, setConfigForTesting, type AppConfig } from "../src/config.ts";
import { createApp } from "../src/http/app.ts";
import { migrate } from "../src/db/migrate.ts";
import { createPool } from "../src/db/client.ts";
import { MockSmsProvider, setSmsProviderForTesting } from "../src/providers/sms.ts";
import { SESSION_COOKIE, CSRF_COOKIE } from "../../shared/protocol.ts";

/**
 * 测试夹具：真实 PostgreSQL + 真实 Express 应用 + mock 短信。
 * 每个测试文件使用独立库（jiayi_test），before 全量清空重建迁移。
 */
export interface HttpResponse {
  status: number;
  body: any;
  headers: Headers;
}

export interface TestClient {
  csrfToken: string | null;
  cookieJar: Map<string, string>;
  get(path: string, init?: { origin?: string }): Promise<HttpResponse>;
  post(path: string, body?: unknown, init?: { csrf?: string | false; origin?: string; headers?: Record<string, string> }): Promise<HttpResponse>;
  patch(path: string, body?: unknown, init?: { csrf?: string | false; headers?: Record<string, string> }): Promise<HttpResponse>;
  put(path: string, body?: unknown, init?: { csrf?: string | false; headers?: Record<string, string> }): Promise<HttpResponse>;
  delete(path: string, init?: { csrf?: string | false }): Promise<HttpResponse>;
  request(
    method: string,
    path: string,
    body?: unknown,
    init?: { csrf?: string | false; origin?: string; headers?: Record<string, string> },
  ): Promise<HttpResponse>;
  login(phone: string, nickname: string): Promise<HttpResponse>;
  me(): Promise<string>;
}

export interface Harness {
  url: string;
  sms: MockSmsProvider;
  client(): TestClient;
  lastCode(challengeId: string): string;
  phone(): string;
  /** 测试辅助：把某手机号最近验证码的冷却时间提前，模拟时间流逝。 */
  expireOtpCooldown(phone: string): Promise<void>;
  /** 测试辅助：为员工的现有会话补上“短期 assurance”（真实流程由 MFA verify 建立）。 */
  assureStaff(nickname: string): Promise<void>;
  /** 测试辅助：把账号置为已通过实名核验（真实流程由审核员在后台通过）。 */
  grantIdentity(nickname: string): Promise<void>;
  sql(text: string, params?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }>;
  close(): Promise<void>;
}

let phoneCounter = 0;

export function testPhone(): string {
  phoneCounter += 1;
  // 199 号段专供测试；不发送真实短信。
  return `199${String(10000000 + phoneCounter).padStart(8, "0")}`;
}

function parseCookies(setCookie: string[]): Map<string, string> {
  const jar = new Map<string, string>();
  for (const header of setCookie) {
    const [pair] = header.split(";");
    const [name, ...rest] = pair!.split("=");
    jar.set(name!, rest.join("="));
  }
  return jar;
}

export async function startHarness(): Promise<Harness> {
  const base = loadConfig();
  const url = process.env.TEST_DATABASE_URL ?? base.DATABASE_URL;
  const config: AppConfig = { ...base, APP_ENV: "test", DATABASE_URL: url, SMS_PROVIDER: "mock" };
  setConfigForTesting(config);

  const pool = createPool(url, 6);
  // 清空并重建 schema，确保每次测试从确定的迁移状态开始。
  await pool.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
  await pool.query(`CREATE EXTENSION IF NOT EXISTS pgcrypto; CREATE EXTENSION IF NOT EXISTS btree_gist;`);
  await pool.end();
  await migrate(url);

  const sms = new MockSmsProvider();
  setSmsProviderForTesting(sms);

  const app = createApp();
  const server: Server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const poolForSql = createPool(url, 6);

  let clientCounter = 0;
  let identityCounter = 0;

  function makeClient(): TestClient {
    clientCounter += 1;
    // 每个测试客户端使用独立来源 IP，避免测试之间互相触发 IP 频控。
    const clientIp = `10.10.${Math.floor(clientCounter / 250) % 250}.${(clientCounter % 250) + 1}`;
    const jar = new Map<string, string>();
    const client: TestClient = {
      csrfToken: null,
      cookieJar: jar,
      async request(method, path, body, init = {}) {
        const headers: Record<string, string> = {
          accept: "application/json",
          "x-forwarded-for": clientIp,
          ...(init.headers ?? {}),
        };
        if (body !== undefined) headers["content-type"] = "application/json";
        if (jar.size > 0) {
          headers.cookie = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
        }
        if (init.origin) headers.origin = init.origin;
        const csrfOption: string | false | undefined = "csrf" in init ? (init.csrf ?? false) : (client.csrfToken ?? false);
        if (!["GET", "HEAD"].includes(method) && typeof csrfOption === "string") {
          headers["x-csrf-token"] = csrfOption;
        }
        const response = await fetch(baseUrl + path, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const setCookie = response.headers.getSetCookie?.() ?? [];
        if (setCookie.length) {
          const parsed = parseCookies(setCookie);
          for (const [name, value] of parsed) {
            if (value === "" ) jar.delete(name);
            else jar.set(name, value);
          }
        }
        const text = await response.text();
        let parsedBody: unknown = null;
        try {
          parsedBody = text ? JSON.parse(text) : null;
        } catch {
          parsedBody = text;
        }
        const result: HttpResponse = { status: response.status, body: parsedBody, headers: response.headers };
        if (parsedBody && typeof parsedBody === "object" && "data" in (parsedBody as any)) {
          const data = (parsedBody as any).data;
          if (data?.csrfToken) client.csrfToken = data.csrfToken;
        }
        return result;
      },
      get(path, init) {
        return this.request("GET", path, undefined, init ?? {});
      },
      post(path, body, init) {
        return this.request("POST", path, body, init ?? {});
      },
      patch(path, body, init) {
        return this.request("PATCH", path, body, init ?? {});
      },
      put(path, body, init) {
        return this.request("PUT", path, body, init ?? {});
      },
      delete(path, init) {
        return this.request("DELETE", path, undefined, init ?? {});
      },
      async login(phone, nickname) {
        const otp = await this.post("/api/v1/auth/otp", { phone, purpose: "LOGIN" }, { csrf: false });
        if (otp.status !== 200) return otp;
        const code = lookupCode(otp.body.data.challengeId);
        return this.post(
          "/api/v1/auth/verify",
          {
            challengeId: otp.body.data.challengeId,
            code,
            adultDeclared: true,
            agreementVersions: { USER_AGREEMENT: "v1-draft", PRIVACY_POLICY: "v1-draft" },
            nickname,
          },
          { csrf: false },
        );
      },
      async me() {
        const res = await this.post("/api/v1/auth/csrf", {}, { csrf: client.csrfToken ?? false });
        if (this.csrfToken) this.cookieJar.set(CSRF_COOKIE, this.csrfToken);
        return this.csrfToken ?? "";
      },
    };
    return client;
  }

  function lookupCode(challengeId: string): string {
    const entry = sms.outbox.get(challengeId);
    if (!entry) throw new Error(`测试未找到挑战 ${challengeId} 的验证码`);
    return entry.code;
  }

  return {
    url: baseUrl,
    sms,
    client: makeClient,
    lastCode: lookupCode,
    phone: testPhone,
    async expireOtpCooldown(phone: string) {
      const { phoneLookupHmac } = await import("../src/crypto/keys.ts");
      const lookup = phoneLookupHmac(phone);
      await poolForSql.query(
        `UPDATE otp_challenges SET created_at = created_at - interval '2 minutes' WHERE phone_lookup_hmac=$1`,
        [lookup],
      );
      await poolForSql.query(
        `UPDATE rate_limits SET window_start = window_start - interval '2 minutes' WHERE scope_key LIKE $1`,
        [`%${lookup}%`],
      );
    },
    async assureStaff(nickname: string) {
      await poolForSql.query(
        `UPDATE sessions SET staff_assurance_at=now() WHERE revoked_at IS NULL
           AND user_id=(SELECT id FROM users WHERE nickname=$1)`,
        [nickname],
      );
    },
    async grantIdentity(nickname: string) {
      const { encryptIdentity, identityDigest } = await import("../src/crypto/pii.ts");
      const user = await poolForSql.query(`SELECT id FROM users WHERE nickname=$1`, [nickname]);
      const userId = user.rows[0]?.id;
      if (!userId) throw new Error(`测试未找到用户 ${nickname}`);
      // 每个账号用唯一证件号，避免撞上 id_number_digest 的唯一约束（各测试文件独立建库，从 5000 起编号即可）。
      identityCounter += 1;
      const idNumber = `33010619900101${String(5000 + identityCounter).padStart(4, "0")}`;
      await poolForSql.query(
        `INSERT INTO lender_identities (user_id, legal_name_ciphertext, id_number_ciphertext, id_number_digest, state, reviewed_at)
         VALUES ($1, $2, $3, $4, 'VERIFIED', now())
         ON CONFLICT (user_id) DO UPDATE SET state='VERIFIED', reviewed_at=now()`,
        [userId, encryptIdentity("测试用户"), encryptIdentity(idNumber), identityDigest(idNumber)],
      );
    },
    async sql(text, params) {
      const result = await poolForSql.query(text, params as never[]);
      return { rows: result.rows, rowCount: result.rowCount };
    },
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      await poolForSql.end();
    },
  };
}

export { SESSION_COOKIE, CSRF_COOKIE, randomInt };
