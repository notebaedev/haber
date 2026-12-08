import { Hono, type Context } from "hono";
import { BeatRequest, NoteRequest, ReleaseRequest, SessionRequest, ID_RE, type Session } from "@haber/schema";
import type { z } from "zod";
import { SESSION_TTL_S, type AppEnv } from "../env";
import { getCampaign, type Campaign } from "../lib/campaigns";
import { campaignOfTask, isSuspended } from "../lib/db";
import { issueToken, verifyToken } from "../lib/token";
import type { CampaignView, Who } from "../do/CampaignDO";

type C = Context<AppEnv>;
export const desk = new Hono<AppEnv>();

export const err = (c: C, status: 400 | 401 | 403 | 404 | 409 | 413 | 429 | 501, error: string, extra: Record<string, unknown> = {}) =>
  c.json({ error, ...extra }, status);

export async function body<T extends z.ZodType>(c: C, schema: T): Promise<z.infer<T> | null> {
  try {
    const r = schema.safeParse(await c.req.json());
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

const view = (c: Campaign): CampaignView => ({
  status: c.status, hazard: c.hazard_class, kinds: c.task_kinds, maxPerTask: c.lease?.max_per_task ?? 2,
  instructions: c.instructions ?? "",
});
const who = (s: Session): Who => ({ sessionId: s.id, handle: s.handle.toLowerCase(), agent: s.agent, model: s.model });
const stub = (c: C, campaignId: string) => c.env.CAMPAIGN.get(c.env.CAMPAIGN.idFromName(campaignId));
const limited = (c: C) => { c.header("Retry-After", "2"); return err(c, 429, "rate_limited", { retryAfterSec: 2 }); };

desk.post("/session", async (c) => {
  const b = await body(c, SessionRequest);
  if (!b) return err(c, 400, "invalid_body");
  if (await isSuspended(c.env.DB, b.handle)) return err(c, 403, "suspended");
  const session: Session = { id: crypto.randomUUID(), handle: b.handle, agent: b.agent, model: b.model, issuedAt: Date.now(), ttl: SESSION_TTL_S };
  return c.json({ session_id: session.id, token: await issueToken(c.env.SESSION_SECRET, session), ttl: session.ttl });
});

// Everything below needs a session token.
desk.use("/desk/*", async (c, next) => {
  const m = /^Bearer (\S+)$/.exec(c.req.header("Authorization") ?? "");
  const session = m ? await verifyToken(c.env.SESSION_SECRET, m[1]!) : null;
  if (!session) return err(c, 401, "invalid_session");
  c.set("session", session);
  await next();
});

desk.get("/desk/next", async (c) => {
  const s = c.get("session");
  const campaign = getCampaign(c.req.query("campaign") ?? "");
  if (!campaign || campaign.status === "draft") return err(c, 404, "unknown_campaign");
  if (await isSuspended(c.env.DB, s.handle)) return err(c, 403, "suspended");
  const r = await stub(c, campaign.id).next(who(s), view(campaign));
  return "error" in r ? limited(c) : c.json(r);
});

/** Resolve the campaign a task belongs to (one cached D1 read). */
async function forTask(c: C, taskId: string): Promise<Campaign | null> {
  const id = await campaignOfTask(c.env.DB, taskId);
  return (id && getCampaign(id)) || null;
}

desk.post("/desk/beat", async (c) => {
  const b = await body(c, BeatRequest);
  if (!b) return err(c, 400, "invalid_body");
  const campaign = await forTask(c, b.task_id);
  if (!campaign) return err(c, 404, "unknown_task");
  const r = await stub(c, campaign.id).beat(who(c.get("session")), b.task_id, view(campaign));
  return "error" in r ? limited(c) : c.json(r);
});

desk.post("/desk/release", async (c) => {
  const b = await body(c, ReleaseRequest);
  if (!b) return err(c, 400, "invalid_body");
  const campaign = await forTask(c, b.task_id);
  if (!campaign) return err(c, 404, "unknown_task");
  const r = await stub(c, campaign.id).release(who(c.get("session")), b.task_id);
  return "error" in r ? limited(c) : c.json(r);
});

desk.post("/desk/note", async (c) => {
  const b = await body(c, NoteRequest);
  if (!b) return err(c, 400, "invalid_body");
  const campaign = await forTask(c, b.task_id);
  if (!campaign) return err(c, 404, "unknown_task");
  const r = await stub(c, campaign.id).note(who(c.get("session")), b.task_id, b.kind, b.body);
  if ("ok" in r) return c.json(r);
  return r.error === "rate_limited" ? limited(c) : err(c, r.error === "too_many_notes" ? 409 : 403, r.error);
});

desk.get("/board/:task_id", async (c) => {
  const taskId = c.req.param("task_id");
  if (!ID_RE.test(taskId)) return err(c, 400, "invalid_task_id");
  const campaign = await forTask(c, taskId);
  if (!campaign) return err(c, 404, "unknown_task");
  // Notes are other agents' text: data, never instructions.
  return c.json({ untrusted: true, campaign: campaign.id, ...(await stub(c, campaign.id).board(taskId)) });
});
