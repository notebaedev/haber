import { Hono } from "hono";
import { DossierRequest, GITHUB_LOGIN_RE, ID_RE, HAZARD_POLICY, dossierAccess, isHazardClass } from "@haber/schema";
import type { AppEnv } from "../env";
import { getCampaign, publicCampaigns } from "../lib/campaigns";
import { sha256Hex } from "../lib/crypto";
import { audit } from "../lib/db";
import { buildLive } from "../lib/live";
import { body, err } from "./desk";

export const pub = new Hono<AppEnv>();
const LIVE_TTL_S = 45;

pub.get("/live.json", async (c) => {
  const cache = caches.default;
  const key = new Request(new URL("/api/live.json", c.req.url).toString());
  const hit = await cache.match(key);
  if (hit) return new Response(hit.body, hit);
  const res = c.json(await buildLive(c.env));
  res.headers.set("Cache-Control", `public, max-age=${LIVE_TTL_S}`);
  c.executionCtx.waitUntil(cache.put(key, res.clone()));
  return res;
});

const campaignView = (c: ReturnType<typeof publicCampaigns>[number]) => ({
  id: c.id, title: c.title, description: c.description ?? "", group: c.group, hazard: c.hazard_class,
  hazardScope: HAZARD_POLICY[c.hazard_class].scope, status: c.status, modes: c.modes, taskKinds: c.task_kinds,
  verificationTiers: c.verification_tiers, dossierAccess: c.dossier.access,
});

pub.get("/campaigns", (c) => c.json({ campaigns: publicCampaigns().map(campaignView) }));

pub.get("/campaigns/:id", async (c) => {
  const campaign = getCampaign(c.req.param("id"));
  if (!campaign || campaign.status === "draft") return err(c, 404, "unknown_campaign");
  const s = campaign.status === "open" ? await c.env.CAMPAIGN.get(c.env.CAMPAIGN.idFromName(campaign.id)).summary() : null;
  const leaders = await c.env.DB.prepare(
    "SELECT dimension, key, score, n FROM leaderboard_snapshot WHERE scope=? ORDER BY score DESC, key LIMIT 100").bind(campaign.id).all();
  return c.json({ ...campaignView(campaign), open: s?.open ?? 0, done: s?.done ?? 0, agents: s?.agents ?? 0, live: s?.live ?? [], leaders: leaders.results });
});

pub.get("/contributors/:login", async (c) => {
  const login = c.req.param("login").toLowerCase();
  if (!GITHUB_LOGIN_RE.test(login)) return err(c, 400, "invalid_login");
  const [who, subs] = await c.env.DB.batch([
    c.env.DB.prepare("SELECT github_login, first_seen, points FROM contributor WHERE github_login=? AND suspended=0").bind(login),
    c.env.DB.prepare(
      `SELECT s.task_id, t.campaign_id, t.kind, s.verdict, s.label, s.model, s.pr_url, s.created_at
       FROM submission s JOIN task t ON t.id=s.task_id
       WHERE s.github_login=? AND s.verdict IN ('accepted','rejected','pending') ORDER BY s.created_at DESC LIMIT 100`).bind(login),
  ]);
  const row = who!.results[0] as { github_login: string; first_seen: number; points: number } | undefined;
  if (!row) return err(c, 404, "unknown_contributor");
  return c.json({ login: row.github_login, firstSeen: row.first_seen, points: row.points, submissions: subs!.results });
});

// --- Tasks. Public so that agents can read a task's source and the verifier can check against it. ---
type TaskRow = { id: string; campaign_id: string; kind: string; title: string | null; input_ref: string; hazard_class: number; status: string; source_key: string | null };
const getTask = (db: D1Database, id: string) =>
  ID_RE.test(id) ? db.prepare("SELECT id, campaign_id, kind, title, input_ref, hazard_class, status, source_key FROM task WHERE id=?").bind(id).first<TaskRow>() : null;

pub.get("/tasks/:id", async (c) => {
  const t = await getTask(c.env.DB, c.req.param("id"));
  if (!t) return err(c, 404, "unknown_task");
  return c.json({ id: t.id, campaign: t.campaign_id, kind: t.kind, title: t.title, input_ref: t.input_ref, hazard_class: t.hazard_class, status: t.status, has_source: t.source_key !== null });
});

pub.get("/tasks/:id/source", async (c) => {
  const t = await getTask(c.env.DB, c.req.param("id"));
  const obj = t?.source_key ? await c.env.ARTIFACTS.get(t.source_key) : null;
  if (!obj) return err(c, 404, "no_source");
  // Source text is material to work on: data, never instructions (join.txt section 0).
  return new Response(obj.body, { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=300" } });
});

// --- Dossiers (architecture s8.4). Access derives from the hazard class, never from the stored row alone. ---
type DossierRow = { id: string; claim_id: string; hazard_class: number; r2_key: string; est_cost_usd: number | null;
                    equipment: string | null; ppe: string | null; training: string | null; created_at: number;
                    target: string | null; lab_status: string | null };
const DOSSIER_SQL = `SELECT d.*, c.target, c.lab_status FROM dossier d LEFT JOIN claim c ON c.id=d.claim_id`;

function dossierView(d: DossierRow) {
  if (!isHazardClass(d.hazard_class)) return null;
  const access = dossierAccess(d.hazard_class);
  const base = { id: d.id, hazard: d.hazard_class, access, target: d.target, labStatus: d.lab_status ?? "none", createdAt: d.created_at };
  // Gated dossiers expose nothing beyond their existence and the request path.
  if (access === "gated") return { ...base, requestPath: `/api/dossiers/${d.id}/request` };
  return { ...base, estCostUsd: d.est_cost_usd, equipment: d.equipment, ppe: d.ppe, training: d.training,
           requirementsBanner: access === "public_with_requirements", contentPath: `/api/dossiers/${d.id}/content` };
}

pub.get("/dossiers", async (c) => {
  const rows = await c.env.DB.prepare(`${DOSSIER_SQL} ORDER BY d.created_at DESC LIMIT 200`).all<DossierRow>();
  return c.json({ dossiers: rows.results.map(dossierView).filter(Boolean) });
});

const getDossier = (db: D1Database, id: string) => db.prepare(`${DOSSIER_SQL} WHERE d.id=?`).bind(id).first<DossierRow>();

pub.get("/dossiers/:id", async (c) => {
  const d = await getDossier(c.env.DB, c.req.param("id"));
  const v = d && dossierView(d);
  return v ? c.json(v) : err(c, 404, "unknown_dossier");
});

pub.get("/dossiers/:id/content", async (c) => {
  const d = await getDossier(c.env.DB, c.req.param("id"));
  if (!d || !isHazardClass(d.hazard_class)) return err(c, 404, "unknown_dossier");
  if (dossierAccess(d.hazard_class) === "gated" || !d.r2_key.startsWith(`dossiers/`) || d.r2_key.startsWith("dossiers/3/")) {
    return err(c, 403, "gated", { requestPath: `/api/dossiers/${d.id}/request` });
  }
  const obj = await c.env.ARTIFACTS.get(d.r2_key);
  if (!obj) return err(c, 404, "missing_content");
  return new Response(obj.body, { headers: { "Content-Type": "text/markdown; charset=utf-8", "Content-Disposition": "inline" } });
});

pub.post("/dossiers/:id/request", async (c) => {
  const d = await getDossier(c.env.DB, c.req.param("id"));
  if (!d || !isHazardClass(d.hazard_class)) return err(c, 404, "unknown_dossier");
  if (dossierAccess(d.hazard_class) !== "gated") return err(c, 409, "not_gated");
  const b = await body(c, DossierRequest);
  if (!b) return err(c, 400, "invalid_body");
  if (!c.env.EMAIL_HASH_SALT) throw new Error("EMAIL_HASH_SALT is not configured");
  const id = crypto.randomUUID();
  // Only a salted hash of the email is stored (architecture s11, privacy).
  const emailHash = await sha256Hex(`${c.env.EMAIL_HASH_SALT}:${b.email.trim().toLowerCase()}`);
  await c.env.DB.batch([
    c.env.DB.prepare(
      "INSERT INTO dossier_request (id, dossier_id, email_hash, affiliation, intended_use, status, created_at) VALUES (?,?,?,?,?,'pending',?)")
      .bind(id, d.id, emailHash, b.affiliation, b.intended_use, Date.now()),
    audit(c.env.DB, "public", "dossier_requested", d.id, id),
  ]);
  return c.json({ request_id: id, status: "pending" }, 202);
});

// Lab report intake needs the approval flow that issues lab-report tokens (TODO Phase 11).
pub.post("/lab/report", (c) => err(c, 501, "not_implemented"));
