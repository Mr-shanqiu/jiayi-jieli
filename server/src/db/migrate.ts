import { fileURLToPath } from "node:url";
import path from "node:path";
import { createHash } from "node:crypto";
import "dotenv/config";
import { createPool } from "./client.ts";
import { MIGRATIONS } from "./migrations.ts";

/**
 * 迁移执行器：按文件名顺序，每个迁移在独立事务中执行并写入 schema_migrations。
 * 已执行的迁移不会重复执行；校验 checksum，防止已应用迁移被静默改写。
 */
export async function migrate(databaseUrl: string, log: (message: string) => void = () => {}): Promise<void> {
  const pool = createPool(databaseUrl);
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id text PRIMARY KEY,
        checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    const applied = await client.query<{ id: string; checksum: string }>(
      "SELECT id, checksum FROM schema_migrations",
    );
    const appliedMap = new Map(applied.rows.map((row) => [row.id, row.checksum]));

    for (const migration of MIGRATIONS) {
      const checksum = createHash("sha256").update(migration.sql).digest("hex");
      const existing = appliedMap.get(migration.id);
      if (existing) {
        if (existing !== checksum) {
          throw new Error(`迁移 ${migration.id} 已被修改（checksum 不一致），禁止改写已应用迁移`);
        }
        continue;
      }
      await client.query("BEGIN");
      try {
        await client.query(migration.sql);
        await client.query("INSERT INTO schema_migrations (id, checksum) VALUES ($1,$2)", [
          migration.id,
          checksum,
        ]);
        await client.query("COMMIT");
        log(`applied ${migration.id}`);
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`迁移 ${migration.id} 失败：${(error as Error).message}`);
      }
    }
  } finally {
    client.release();
    await pool.end();
  }
}

const isDirectRun =
  process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isDirectRun) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("缺少 DATABASE_URL");
    process.exit(1);
  }
  migrate(url, (message) => console.log(message))
    .then(() => {
      console.log("迁移完成");
    })
    .catch((error) => {
      console.error(error.message);
      process.exit(1);
    });
}
