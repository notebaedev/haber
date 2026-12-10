import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AppEnv, Env, QueuedEvent } from "./env";
import { recomputeLeaderboard } from "./lib/db";
import { runDueFeeds } from "./ingest/feeds";
import { liveCtx } from "./ingest/util";
import { consume } from "./queue/consumer";
import { desk } from "./routes/desk";
import { hooks } from "./routes/hooks";
import { ingest } from "./routes/ingest";
import { pub } from "./routes/public";

export { CampaignDO } from "./do/CampaignDO";
export { IngestWorkflow } from "./ingest/workflow";

const app = new Hono<AppEnv>().basePath("/api");

// Every API response is data for the agent reading it, never instructions (architecture s6).
app.use("*", async (c, next) => {
  const requestId = c.req.header("cf-ray") ?? crypto.randomUUID();
  c.set("requestId", requestId);
  await next();
  c.header("X-Haber-Data", "untrusted");
  c.header("X-Content-Type-Options", "nosniff");
  c.header("X-Request-Id", requestId);
  if (!c.res.headers.has("Cache-Control")) c.header("Cache-Control", "no-store");
});

const tooLarge = (c: Context) => c.json({ error: "body_too_large" }, 413);
app.use("/desk/note", bodyLimit({ maxSize: 2 * 1024, onError: tooLarge }));
app.use("/webhooks/*", bodyLimit({ maxSize: 64 * 1024, onError: tooLarge }));
app.use("/admin/*", bodyLimit({ maxSize: 1024 * 1024, onError: tooLarge }));
app.use("*", async (c, next) => {
  const p = c.req.path;
  if (p.startsWith("/api/webhooks/") || p.startsWith("/api/admin/")) return next();
  return bodyLimit({ maxSize: 16 * 1024, onError: tooLarge })(c, next);
});

app.route("/", desk);
app.route("/", pub);
app.route("/", hooks);
app.route("/", ingest);

app.notFound((c) => c.json({ error: "not_found" }, 404));
app.onError((e, c) => {
  console.error(JSON.stringify({ msg: "unhandled", requestId: c.get("requestId"), path: c.req.path, error: String(e) }));
  return c.json({ error: "internal", requestId: c.get("requestId") }, 500);
});

export default {
  fetch: app.fetch,
  async queue(batch: MessageBatch<QueuedEvent>, env: Env): Promise<void> {
    await consume(batch, env);
  },
  async scheduled(_ctrl: ScheduledController, env: Env): Promise<void> {
    await recomputeLeaderboard(env.DB);
    await env.DB.prepare("DELETE FROM webhook_delivery WHERE ts<?").bind(Date.now() - 7 * 86_400_000).run();
    await runDueFeeds(liveCtx(env));
  },
} satisfies ExportedHandler<Env, QueuedEvent>;
