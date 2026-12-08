import { VerdictEvent } from "@haber/schema";
import type { Env, QueuedEvent } from "../env";
import { applyVerdict, audit, recomputeLeaderboard } from "../lib/db";

/**
 * Queue consumer: applies verdict events posted by the trusted merge workflow.
 * Malformed events are acknowledged and logged (retrying cannot fix them); transient failures
 * are retried by the queue and end up in the DLQ after max_retries.
 */
export async function consume(batch: MessageBatch<QueuedEvent>, env: Env): Promise<void> {
  let changed = false;
  for (const msg of batch.messages) {
    const { event, payload, delivery } = msg.body;
    try {
      if (event !== "haber_verdict") { msg.ack(); continue; }
      const parsed = VerdictEvent.safeParse(payload);
      if (!parsed.success || !parsed.data.pr_url.startsWith("https://github.com/")) {
        await audit(env.DB, "pipeline", "event_dropped", delivery, "malformed verdict event").run();
        msg.ack();
        continue;
      }
      const result = await applyVerdict(env, parsed.data);
      if (result === "applied") changed = true;
      else if (result !== "duplicate") await audit(env.DB, "pipeline", "event_dropped", delivery, result).run();
      msg.ack();
    } catch (e) {
      console.error(JSON.stringify({ msg: "consume failed", delivery, error: String(e) }));
      msg.retry();
    }
  }
  if (changed) await recomputeLeaderboard(env.DB);
}
