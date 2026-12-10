import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import type { Env } from "../env";
import { finishRun, stageStep, STAGES, type Cursor } from "./pipeline";
import { IngestError, liveCtx } from "./util";

/**
 * Durable driver for an ingestion run. Each bounded unit of work is one step, so a crash or a
 * flaky download resumes where it stopped; transient failures retry with exponential backoff,
 * and gate or limit failures (IngestError) stop the run at once.
 */
export class IngestWorkflow extends WorkflowEntrypoint<Env, { runId: string }> {
  async run(event: WorkflowEvent<{ runId: string }>, step: WorkflowStep): Promise<void> {
    const { runId } = event.payload;
    const ctx = liveCtx(this.env);
    try {
      for (const stage of STAGES) {
        let cursor: Cursor = 0;
        for (let i = 0; cursor !== null; i++) {
          const at: Cursor = cursor;
          const next: { cursor: Cursor } = await step.do(`${stage}:${i}`, { retries: { limit: 4, delay: "15 seconds", backoff: "exponential" }, timeout: "30 minutes" }, async () => {
            try { return { cursor: await stageStep(ctx, runId, stage, at) }; }
            catch (e) { if (e instanceof IngestError) throw new NonRetryableError(e.message, e.code); throw e; }
          });
          cursor = next.cursor;
        }
      }
      await step.do("finish", () => finishRun(ctx, runId));
    } catch (e) {
      await step.do("fail", () => finishRun(ctx, runId, e instanceof Error ? e.message : String(e)));
      throw e;
    }
  }
}
