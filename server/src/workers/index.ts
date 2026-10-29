import { processOutboxBatch, runWorkerTick } from "./runner.ts";

/**
 * worker 进程入口（T-14）：常驻轮询 scheduled_jobs 与 outbox。
 *
 * 用法：
 *   npm run worker              # 常驻，默认 15s 一轮（WORKER_INTERVAL_MS 可调）
 *   npm run worker -- --once    # 只跑一轮后退出（联调/巡检）
 *
 * 部署说明：生产环境 worker 与 API 同库但独立进程；数据库是唯一任务事实来源，
 * 进程重启不丢任务（租约过期自动接管）。
 */

const ONCE = process.argv.includes("--once");
const INTERVAL_MS = Math.max(1000, Number(process.env.WORKER_INTERVAL_MS ?? 15_000));

async function tick(): Promise<void> {
  const now = new Date();
  const jobs = await runWorkerTick({ now });
  const outbox = await processOutboxBatch({ now });
  console.log(
    `[worker] ${now.toISOString()} jobs(claimed=${jobs.claimed} done=${jobs.done} wait=${jobs.waiting} retry=${jobs.retried} failed=${jobs.failed}) outbox(processed=${outbox.processed} failed=${outbox.failed})`,
  );
}

if (ONCE) {
  await tick();
  process.exit(0);
} else {
  console.log(`[worker] started pid=${process.pid} interval=${INTERVAL_MS}ms（Ctrl+C 停止）`);
  let stopping = false;
  const stop = () => {
    stopping = true;
    console.log("[worker] 收到停止信号，本轮结束后退出");
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  while (!stopping) {
    await tick().catch((error) => console.error("[worker] tick error:", error));
    await new Promise((resolve) => setTimeout(resolve, INTERVAL_MS));
  }
  process.exit(0);
}
