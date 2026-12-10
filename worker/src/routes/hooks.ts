import { Hono, type MiddlewareHandler } from "hono";
import { AdminTaskCreate, ID_RE, RouteBrief, TaskManifest, taskAllowedInCampaign } from "@haber/schema";
import type { AppEnv } from "../env";
import { getCampaign, listCampaigns } from "../lib/campaigns";
import { safeEqual, verifyGithubSignature } from "../lib/crypto";
import { audit, recomputeLeaderboard, seedTasks, syncCampaigns } from "../lib/db";
import { createTaskWithSource } from "../lib/tasks";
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
export const adminAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const m = /^Bearer (\S+)$/.exec(c.req.header("Authorization") ?? "");
  if (!c.env.ADMIN_TOKEN || !m || !(await safeEqual(m[1]!, c.env.ADMIN_TOKEN))) return err(c, 401, "unauthorized");
  await next();
};
hooks.use("/admin/*", adminAuth);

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

// --- Task management (used by the admin page at /admin/) ---

hooks.get("/admin/campaigns", async (c) => {
  const counts = await c.env.DB.prepare("SELECT campaign_id, status, COUNT(*) AS n FROM task GROUP BY campaign_id, status")
    .all<{ campaign_id: string; status: string; n: number }>();
  return c.json({
    campaigns: listCampaigns().map((k) => ({
      id: k.id, title: k.title, status: k.status, hazard: k.hazard_class, taskKinds: k.task_kinds,
      tasks: Object.fromEntries(counts.results.filter((r) => r.campaign_id === k.id).map((r) => [r.status, r.n])),
    })),
  });
});

hooks.get("/admin/tasks", async (c) => {
  const campaign = getCampaign(c.req.query("campaign") ?? "");
  if (!campaign) return err(c, 404, "unknown_campaign");
  const rows = await c.env.DB.prepare(
    `SELECT t.id, t.kind, t.title, t.hazard_class, t.difficulty, t.status, t.created_at, t.source_key IS NOT NULL AS has_source,
            (SELECT COUNT(*) FROM submission s WHERE s.task_id=t.id) AS submissions
     FROM task t WHERE t.campaign_id=? ORDER BY t.created_at DESC, t.id LIMIT 1000`).bind(campaign.id).all();
  return c.json({ campaign: campaign.id, tasks: rows.results });
});

/** Create one task with its source text. The text goes to R2; D1 and the campaign's DO get the task. */
hooks.post("/admin/tasks", async (c) => {
  const b = await body(c, AdminTaskCreate);
  if (!b) return err(c, 400, "invalid_body");
  const campaign = getCampaign(b.campaign);
  if (!campaign) return err(c, 404, "unknown_campaign");
  if (!taskAllowedInCampaign(b.hazard_class, b.kind, campaign)) return err(c, 400, "task_not_allowed_in_campaign");
  // A proposal task's source is its brief: target, baseline, known routes and phase data.
  if (b.kind === "propose_route") {
    let brief: unknown;
    try { brief = JSON.parse(b.source_text); } catch { return err(c, 400, "invalid_route_brief", { detail: "not JSON" }); }
    const r = RouteBrief.safeParse(brief);
    if (!r.success) return err(c, 400, "invalid_route_brief", { detail: r.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`) });
  }
  const suffix = [...crypto.getRandomValues(new Uint8Array(8))].map((x) => (x % 36).toString(36)).join("");
  const id = b.id ?? `${campaign.id.slice(0, 2)}-${suffix}`;
  await syncCampaigns(c.env.DB, listCampaigns());
  const made = await createTaskWithSource(c.env, new URL(c.req.url).origin,
    { id, campaign: campaign.id, kind: b.kind, title: b.title, hazard_class: b.hazard_class, difficulty: b.difficulty ?? 1, source_text: b.source_text }, Date.now());
  if (!made.created) return err(c, 409, "task_id_exists");
  const inputRef = made.input_ref;
  await audit(c.env.DB, "admin", "task_created", id, campaign.id).run();
  return c.json({ id, campaign: campaign.id, input_ref: inputRef }, 201);
});

/** Retire a task (no longer offered; holders are told to stop) or reopen a retired one. */
hooks.post("/admin/tasks/:id/:action{retire|reopen}", async (c) => {
  const id = c.req.param("id");
  const action = c.req.param("action");
  if (!ID_RE.test(id)) return err(c, 400, "invalid_task_id");
  const t = await c.env.DB.prepare("SELECT campaign_id, status FROM task WHERE id=?").bind(id).first<{ campaign_id: string; status: string }>();
  if (!t) return err(c, 404, "unknown_task");
  if (t.status === "done") return err(c, 409, "task_is_done");
  const status = action === "retire" ? "retired" : "open";
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE task SET status=? WHERE id=?").bind(status, id),
    audit(c.env.DB, "admin", `task_${status}`, id),
  ]);
  await c.env.CAMPAIGN.get(c.env.CAMPAIGN.idFromName(t.campaign_id)).setStatus(id, status);
  return c.json({ id, status });
});
