import { Hono } from "hono";
import { TaskManifest, taskAllowedInCampaign } from "@haber/schema";
import type { AppEnv } from "../env";
import { getCampaign, listCampaigns } from "../lib/campaigns";
import { safeEqual, verifyGithubSignature } from "../lib/crypto";
import { audit, recomputeLeaderboard, seedTasks, syncCampaigns } from "../lib/db";
import { body, err } from "./desk";

export const hooks = new Hono<AppEnv>();
const REPLAY_WINDOW_MS = 10 * 60 * 1000;
const DELIVERY_RE = /^[A-Za-z0-9-]{8,64}$/;

/**
 * Signed events. `haber_verdict` is posted by the trusted merge workflow using the same
 * HMAC scheme as GitHub webhooks (X-Hub-Signature-256 over the raw body). The handler only
 * authenticates, dedupes and enqueues; the queue consumer does the work.
 */
hooks.post("/webhooks/github", async (c) => {
  const raw = new Uint8Array(await c.req.arrayBuffer());
  if (!(await verifyGithubSignature(c.env.GITHUB_WEBHOOK_SECRET, raw, c.req.header("X-Hub-Signature-256")))) {
    return err(c, 401, "bad_signature");
  }
  const delivery = c.req.header("X-GitHub-Delivery") ?? "";
  const event = c.req.header("X-GitHub-Event") ?? "";
  if (!DELIVERY_RE.test(delivery)) return err(c, 400, "missing_delivery_id");
  let payload: unknown;
  try { payload = JSON.parse(new TextDecoder().decode(raw)); } catch { return err(c, 400, "invalid_body"); }
  if (event === "ping") return c.json({ ok: true });
  if (event !== "haber_verdict") return c.json({ ignored: event }, 202);

  const sentAt = (payload as { sent_at?: unknown } | null)?.sent_at;
  if (typeof sentAt !== "number" || Math.abs(Date.now() - sentAt) > REPLAY_WINDOW_MS) return err(c, 400, "outside_replay_window");
  const fresh = await c.env.DB.prepare("INSERT OR IGNORE INTO webhook_delivery (id, ts) VALUES (?,?)").bind(delivery, Date.now()).run();
  if (fresh.meta.changes === 0) return c.json({ duplicate: true });
  await c.env.GH_EVENTS.send({ delivery, event, payload });
  return c.json({ queued: true }, 202);
});

// --- Admin. Cloudflare Access (SSO + MFA) sits in front of /api/admin/*; the token is defence in depth. ---
hooks.use("/admin/*", async (c, next) => {
  const m = /^Bearer (\S+)$/.exec(c.req.header("Authorization") ?? "");
  if (!c.env.ADMIN_TOKEN || !m || !(await safeEqual(m[1]!, c.env.ADMIN_TOKEN))) return err(c, 401, "unauthorized");
  await next();
});

/** Load a task manifest (tasks/<campaign>.json) into D1 and the campaign's DO. Idempotent. */
hooks.post("/admin/seed", async (c) => {
  const m = await body(c, TaskManifest);
  if (!m) return err(c, 400, "invalid_body");
  const campaign = getCampaign(m.campaign);
  if (!campaign) return err(c, 404, "unknown_campaign");
  const bad = m.tasks.filter((t) => !taskAllowedInCampaign(t.hazard_class, t.kind, campaign)).map((t) => t.id);
  if (bad.length) return err(c, 400, "task_not_allowed_in_campaign", { tasks: bad.slice(0, 20) });
  await syncCampaigns(c.env.DB, listCampaigns());
  await seedTasks(c.env.DB, campaign.id, m.tasks);
  const r = await c.env.CAMPAIGN.get(c.env.CAMPAIGN.idFromName(campaign.id)).seed(m.tasks);
  await audit(c.env.DB, "admin", "seed", campaign.id, `${r.seeded} tasks`).run();
  return c.json(r);
});

hooks.post("/admin/leaderboard", async (c) => {
  await recomputeLeaderboard(c.env.DB);
  return c.json({ ok: true });
});
