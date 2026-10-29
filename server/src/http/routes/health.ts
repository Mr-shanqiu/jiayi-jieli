import { Router } from "express";
import { query } from "../../db/client.ts";
import { MIGRATIONS } from "../../db/migrations.ts";
import { nowIso } from "../../util/time.ts";

/**
 * 健康检查：
 * - /health/live 仅表示进程存活；
 * - /health/ready 检查数据库连接与迁移版本，不返回任何配置机密。
 */
export const healthRouter: Router = Router();

healthRouter.get("/live", (_req, res) => {
  res.status(200).json({ status: "ok", time: nowIso() });
});

healthRouter.get("/ready", async (_req, res) => {
  try {
    await query("SELECT 1");
    const applied = await query<{ id: string }>(`SELECT id FROM schema_migrations`);
    const appliedIds = new Set(applied.rows.map((row) => row.id));
    const missing = MIGRATIONS.filter((migration) => !appliedIds.has(migration.id)).map((m) => m.id);
    if (missing.length > 0) {
      res.status(503).json({ status: "migrations_pending", missing });
      return;
    }
    res.status(200).json({ status: "ready", migrations: appliedIds.size });
  } catch {
    res.status(503).json({ status: "unavailable" });
  }
});
