import type { PoolClient } from "pg";
import { enqueueOutbox } from "./audit.ts";

/**
 * 站内通知：与业务状态同事务写入，event_key 唯一保证重试不重复轰炸（AC-106）。
 * 发送渠道（短信/推送）由 outbox worker 处理，失败不回滚已成功的业务。
 */
export async function notify(
  client: PoolClient,
  input: { userId: string; eventKey: string; title: string; body: string; targetPath: string; type?: string },
): Promise<void> {
  const inserted = await client.query(
    `INSERT INTO notifications (user_id, event_key, type, title, safe_body, target_path)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (user_id, event_key) DO NOTHING
     RETURNING id`,
    [input.userId, input.eventKey, input.type ?? "ORDER_UPDATE", input.title, input.body, input.targetPath],
  );
  if (inserted.rowCount) {
    await enqueueOutbox(client, {
      eventKey: `notice:${input.eventKey}`,
      eventType: "NOTIFICATION_CREATED",
      payload: { userId: input.userId, eventKey: input.eventKey },
    });
  }
}
