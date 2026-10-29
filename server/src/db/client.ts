import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from "pg";
import { getConfig } from "../config.ts";

let pool: Pool | null = null;

export function getPool(): Pool {
  if (!pool) {
    pool = new Pool({
      connectionString: getConfig().DATABASE_URL,
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    });
  }
  return pool;
}

export function createPool(connectionString: string, max = 10): Pool {
  return new Pool({ connectionString, max, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 5_000 });
}

export async function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params: unknown[] = [],
  client?: PoolClient,
): Promise<QueryResult<T>> {
  return (client ?? getPool()).query<T>(text, params as never[]);
}

/**
 * 事务封装：危险事务统一按 dress → order → payment → fund 顺序加锁，由调用方保证。
 * 提交失败不会留下半写入状态，因为所有写操作都在同一 client 内。
 */
export async function withTransaction<T>(
  fn: (client: PoolClient) => Promise<T>,
  options: { pool?: Pool } = {},
): Promise<T> {
  const target = options.pool ?? getPool();
  const client = await target.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // 连接可能已断开，原错误优先。
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
}
