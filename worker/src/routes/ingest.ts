// Source ingestion, operated from the admin console (/admin/ingest.html). See docs/ingestion.md.
import { Hono, type Context } from "hono";
import { z } from "zod";
import { INGEST_TASK_KINDS, LICENCE_SCOPES } from "@haber/schema";
import type { AppEnv } from "../env";
import { audit } from "../lib/db";
import { discover, lastDiscovery } from "../ingest/release";
import { PUBLIC_FILES, runCounts } from "../ingest/export";
import { approve, invalidateApprovals, licenceClass, licenceView, recordEvidence, toSpdx } from "../ingest/licensing";
import { createRun, loadRun, type RunState } from "../ingest/pipeline";
import { loadExport, loadManifest, publicationBlockers, publishExport, withdrawExport } from "../ingest/publish";
import { getSource, listSources } from "../ingest/registry";
import { dropPaper, feedState, getFeed, listFeeds, loadPaper, publishPaper, runFeed, setFeed } from "../ingest/feeds";
import { IngestError, liveCtx, sha256Hex } from "../ingest/util";
import { body, err } from "./desk";
import { adminAuth } from "./hooks";

export const ingest = new Hono<AppEnv>();
ingest.use("/admin/ingest/*", adminAuth);

const name = z.string().trim().min(2).max(80);
/** Gate failures are answers, not crashes: 409 with the reason code. */
async function gate<T>(c: Context<AppEnv>, fn: () => Promise<T>): Promise<T | Response> {
  try { return await fn(); } catch (e) {
    if (e instanceof IngestError) return err(c, 409, e.code, { detail: e.message });
    throw e;
  }
}
const source = (c: Context<AppEnv>) => getSource(c.req.param("id") ?? "");

ingest.get("/admin/ingest/sources", async (c) => {
  const db = c.env.DB;
  const runs = (await db.prepare(
    "SELECT r.id, r.source_id, r.status, r.stage, r.private_review, r.started_at, r.error FROM ingestion_run r WHERE r.started_at = (SELECT MAX(started_at) FROM ingestion_run x WHERE x.source_id=r.source_id)")
    .all<{ source_id: string }>()).results;
  return c.json({ sources: await Promise.all(listSources().map(async (s) => {
    const d = await lastDiscovery(db, s.id);
    const v = await licenceView(db, s);
    return {
      id: s.id, title: s.title, adapter: s.adapter, repository: s.identity.repository, note: s.licensing.note ?? null,
      licence: { state: v.state, spdx: v.spdx, blockers: v.blockers, fetch_allowed: v.fetchAllowed, publish_allowed: v.publishAllowed },
      checked: d !== null, artifacts: d?.artifacts.filter((a) => a.selected).length ?? 0, last_run: runs.find((r) => r.source_id === s.id) ?? null,
    };
  })) });
});

ingest.get("/admin/ingest/sources/:id", async (c) => {
  const s = source(c);
  if (!s) return err(c, 404, "unknown_source");
  const db = c.env.DB;
  const [release, evidence, approvals, runs, exports] = await Promise.all([
    db.prepare("SELECT id, version, dataset_doi, discovered_at, licence_observed, advertised_records, observed_records FROM source_release WHERE id=?").bind(s.id).first(),
    db.prepare("SELECT * FROM license_evidence WHERE source_id=? ORDER BY retrieved_at DESC LIMIT 50").bind(s.id).all(),
    db.prepare("SELECT * FROM license_approval WHERE source_id=? ORDER BY approved_at DESC LIMIT 50").bind(s.id).all(),
    db.prepare("SELECT id, status, stage, private_review, started_by, started_at, ended_at, error FROM ingestion_run WHERE source_id=? ORDER BY started_at DESC LIMIT 10").bind(s.id).all(),
    db.prepare("SELECT id, run_id, eligible, status, created_at, published_at, withdrawn_at FROM export_manifest WHERE source_id=? ORDER BY created_at DESC LIMIT 10").bind(s.id).all(),
  ]);
  const articles = await Promise.all((s.access.articles ?? []).map(async (a) => ({ doi: a.doi, url: a.url, licence: await licenceView(db, s, a.doi.toLowerCase()) })));
  return c.json({ config: s, release, listing: await lastDiscovery(db, s.id), licence: await licenceView(db, s), articles,
    evidence: evidence.results, approvals: approvals.results, runs: runs.results, exports: exports.results });
});

/** Metadata only: lists the pinned release's files and records what the repository says about its licence. */
ingest.post("/admin/ingest/sources/:id/discover", async (c) => {
  const s = source(c);
  if (!s) return err(c, 404, "unknown_source");
  const r = await gate(c, () => discover(liveCtx(c.env), s));
  if (r instanceof Response) return r;
  await audit(c.env.DB, "admin", "ingest_discover", s.id).run();
  return c.json({ listing: r, licence: await licenceView(c.env.DB, s) });
});

const Evidence = z.strictObject({
  artifact: z.string().max(120).optional(), licence: z.string().min(2).max(60), quotation: z.string().trim().min(10).max(2000),
  evidence_url: z.url().max(400).refine((u) => u.startsWith("https://")), scope: z.enum(LICENCE_SCOPES), recorded_by: name,
});
/** A reviewer's own evidence: the licence statement they read, quoted exactly, and where they read it. */
ingest.post("/admin/ingest/sources/:id/evidence", async (c) => {
  const s = source(c);
  if (!s) return err(c, 404, "unknown_source");
  const b = await body(c, Evidence);
  if (!b) return err(c, 400, "invalid_body");
  const spdx = toSpdx(b.licence);
  if (!spdx || licenceClass(spdx) === "missing") return err(c, 400, "unrecognised_licence", { detail: "Use an SPDX id such as CC-BY-4.0 or CC0-1.0, or the licence URL." });
  const id = await recordEvidence(c.env.DB, { source_id: s.id, artifact: (b.artifact ?? "*").toLowerCase(), origin: "reviewer", spdx, licence_version: spdx.match(/\d\.\d$/)?.[0] ?? null,
    quotation: b.quotation, evidence_url: b.evidence_url, retrieved_at: Date.now(), evidence_sha256: await sha256Hex(`${b.evidence_url}\n${b.quotation}`), scope: b.scope, recorded_by: b.recorded_by });
  await audit(c.env.DB, b.recorded_by, "ingest_evidence", s.id, id).run();
  return c.json({ id, spdx, class: licenceClass(spdx) }, 201);
});

const Approve = z.strictObject({ evidence_id: z.string().max(40), reviewer: name, artifact: z.string().max(120).optional(), confirm: z.literal(true) });
ingest.post("/admin/ingest/sources/:id/approve", async (c) => {
  const s = source(c);
  if (!s) return err(c, 404, "unknown_source");
  const b = await body(c, Approve);
  if (!b) return err(c, 400, "invalid_body");
  const artifact = (b.artifact ?? "*").toLowerCase();
  const r = await gate(c, () => approve(c.env.DB, s, { evidence_id: b.evidence_id, reviewer: b.reviewer, artifact }, Date.now()));
  if (r instanceof Response) return r;
  await audit(c.env.DB, b.reviewer, "ingest_licence_approved", s.id, `${r.id} ${r.spdx} ${artifact}`).run();
  return c.json({ approval: r, licence: await licenceView(c.env.DB, s, artifact) }, 201);
});

ingest.post("/admin/ingest/sources/:id/revoke", async (c) => {
  const s = source(c);
  if (!s) return err(c, 404, "unknown_source");
  const b = await body(c, z.strictObject({ reviewer: name, confirm: z.literal(true) }));
  if (!b) return err(c, 400, "invalid_body");
  const n = await invalidateApprovals(c.env.DB, s.id, `revoked by ${b.reviewer}`, "revoked");
  await audit(c.env.DB, b.reviewer, "ingest_licence_revoked", s.id, String(n)).run();
  return c.json({ revoked: n });
});

/** Start a run. It executes as a Cloudflare Workflow; poll GET /admin/ingest/runs/:id for progress. */
ingest.post("/admin/ingest/sources/:id/runs", async (c) => {
  const s = source(c);
  if (!s) return err(c, 404, "unknown_source");
  const b = await body(c, z.strictObject({ private_review: z.boolean().optional(), started_by: name }));
  if (!b) return err(c, 400, "invalid_body");
  const db = c.env.DB;
  const busy = await db.prepare("SELECT id FROM ingestion_run WHERE source_id=? AND status IN ('queued','running') AND started_at>?").bind(s.id, Date.now() - 6 * 3_600_000).first<{ id: string }>();
  if (busy) return err(c, 409, "run_in_progress", { run: busy.id });
  const v = await licenceView(db, s);
  if (v.state === "denied") return err(c, 409, "licence_gate", { blockers: v.blockers });
  if (!b.private_review && s.identity.repository !== "manifest" && !v.fetchAllowed) return err(c, 409, "licence_gate", { state: v.state, blockers: v.blockers });
  const ctx = liveCtx(c.env);
  const runId = await createRun(ctx, s, { privateReview: b.private_review === true, startedBy: b.started_by });
  await c.env.INGEST.create({ id: runId, params: { runId } });
  await audit(db, b.started_by, b.private_review ? "ingest_run_private" : "ingest_run", s.id, runId).run();
  return c.json({ run: runId }, 202);
});

ingest.get("/admin/ingest/runs/:id", async (c) => {
  const run = await loadRun(c.env.DB, c.req.param("id"));
  if (!run) return err(c, 404, "unknown_run");
  const state = JSON.parse(run.state) as RunState;
  const db = c.env.DB;
  const tally = async (sql: string) => Object.fromEntries((await db.prepare(sql).bind(run.id).all<{ k: string; n: number }>()).results.map((r) => [r.k, r.n]));
  return c.json({
    id: run.id, source: run.source_id, status: run.status, stage: run.stage, private_review: run.private_review === 1, started_by: run.started_by, started_at: run.started_at, ended_at: run.ended_at,
    error: run.error, versions: JSON.parse(run.versions), notes: state.notes ?? [], export: state.export_id ?? null,
    artifacts: (state.artifacts ?? []).map((a) => ({ name: a.name, size: a.size, sha256: a.sha256, records: a.total ?? null })),
    ...(await runCounts(db, run.id, state)),
    screening: await tally("SELECT status AS k, COUNT(*) AS n FROM screening_decision WHERE run_id=? GROUP BY status"),
    reasons: await tally("SELECT j.value AS k, COUNT(*) AS n FROM screening_decision s, json_each(s.reasons) j WHERE s.run_id=? GROUP BY j.value"),
    candidates: await tally("SELECT kind || ' / ' || json_extract(doc,'$.input_mode') || ' / ' || status AS k, COUNT(*) AS n FROM task_candidate WHERE run_id=? GROUP BY 1"),
  });
});

/** Records by screening result, for a reviewer to look through. Private-catalog view: includes excluded records. */
ingest.get("/admin/ingest/runs/:id/records", async (c) => {
  const status = z.enum(["eligible", "excluded", "needs_review"]).safeParse(c.req.query("status") ?? "needs_review");
  if (!status.success) return err(c, 400, "invalid_status");
  const rows = await c.env.DB.prepare(
    `SELECT n.id, n.kind, n.paper_doi, s.reasons, json_extract(n.doc,'$.targets[0].raw') AS target, json_extract(n.doc,'$.synthesis_type.route') AS route, n.flags
     FROM normalized_record n JOIN screening_decision s ON s.record_id=n.id WHERE n.run_id=? AND s.status=? AND n.id>? ORDER BY n.id LIMIT 50`)
    .bind(c.req.param("id"), status.data, c.req.query("after") ?? "").all();
  return c.json({ records: rows.results });
});

ingest.get("/admin/ingest/runs/:id/candidates", async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT id, kind, campaign, status, json_extract(doc,'$.title') AS title, json_extract(doc,'$.input_mode') AS input_mode, json_extract(doc,'$.reasons') AS reasons
     FROM task_candidate WHERE run_id=? AND id>? AND (?3='' OR kind=?3) ORDER BY id LIMIT 50`).bind(c.req.param("id"), c.req.query("after") ?? "", c.req.query("kind") ?? "").all();
  return c.json({ candidates: rows.results });
});

/** One candidate as it would be published. The held-out answer column is never returned by any route. */
ingest.get("/admin/ingest/candidates/:id", async (c) => {
  const r = await c.env.DB.prepare("SELECT doc, status FROM task_candidate WHERE id=?").bind(c.req.param("id")).first<{ doc: string; status: string }>();
  return r ? c.json({ status: r.status, candidate: JSON.parse(r.doc) }) : err(c, 404, "unknown_candidate");
});

ingest.get("/admin/ingest/exports/:id", async (c) => {
  const row = await loadExport(c.env.DB, c.req.param("id"));
  if (!row) return err(c, 404, "unknown_export");
  const { manifest, intact } = await loadManifest(c.env, row);
  const tasks = await c.env.DB.prepare("SELECT status, COUNT(*) AS n FROM task WHERE import_id=? GROUP BY status").bind(row.id).all<{ status: string; n: number }>();
  return c.json({ ...row, intact, manifest, blockers: await publicationBlockers(c.env, row, false), files: PUBLIC_FILES,
    tasks: Object.fromEntries(tasks.results.map((t) => [t.status, t.n])) });
});

async function serveFile(c: Context<AppEnv>, prefix: string, file: string): Promise<Response> {
  if (!(PUBLIC_FILES as readonly string[]).includes(file)) return err(c, 404, "not_found");
  const obj = await c.env.ARTIFACTS.get(prefix + file);
  if (!obj) return err(c, 404, "not_found");
  return new Response(obj.body, { headers: {
    "Content-Type": file.endsWith(".json") ? "application/json" : file.endsWith(".md") ? "text/markdown; charset=utf-8" : "application/x-ndjson; charset=utf-8",
    "Content-Disposition": `attachment; filename="${file}"`,
  } });
}
ingest.get("/admin/ingest/exports/:id/files/:file", async (c) => {
  const row = await loadExport(c.env.DB, c.req.param("id"));
  return row ? serveFile(c, row.r2_prefix, c.req.param("file")) : err(c, 404, "unknown_export");
});

const Publish = z.strictObject({ confirm: z.boolean().optional(), kinds: z.array(z.enum(INGEST_TASK_KINDS)).max(4).optional(), limit: z.number().int().min(1).max(100).optional(), actor: name });
/**
 * Publish up to `limit` task candidates from an export. Without confirm:true this is a dry run
 * that reports blockers and how many tasks would be created. Repeat the call until remaining is 0.
 */
ingest.post("/admin/ingest/exports/:id/publish", async (c) => {
  const row = await loadExport(c.env.DB, c.req.param("id"));
  if (!row) return err(c, 404, "unknown_export");
  const b = await body(c, Publish);
  if (!b) return err(c, 400, "invalid_body");
  const r = await publishExport(c.env, new URL(c.req.url).origin, row, { confirm: b.confirm === true, kinds: b.kinds, limit: b.limit ?? 50, actor: b.actor }, Date.now());
  return c.json(r, r.blockers.length ? 409 : 200);
});

ingest.post("/admin/ingest/exports/:id/withdraw", async (c) => {
  const row = await loadExport(c.env.DB, c.req.param("id"));
  if (!row) return err(c, 404, "unknown_export");
  const b = await body(c, z.strictObject({ confirm: z.literal(true), actor: name }));
  if (!b) return err(c, 400, "invalid_body");
  return c.json(await withdrawExport(c.env, row, b.actor, Date.now()));
});

// --- Public: published imports only. Raw source files and unpublished exports have no public route. ---
ingest.get("/imports", async (c) => {
  const rows = await c.env.DB.prepare("SELECT id, source_id AS source, published_at FROM export_manifest WHERE status='published' ORDER BY published_at DESC LIMIT 100").all();
  return c.json({ imports: rows.results, files: PUBLIC_FILES });
});
ingest.get("/imports/:id/:file", async (c) => {
  const row = await loadExport(c.env.DB, c.req.param("id"));
  if (!row || row.status !== "published") return err(c, 404, "not_found");
  return serveFile(c, row.r2_prefix, c.req.param("file"));
});

// --- Paper feeds: standing searches that file new open-access articles for the campaigns. ---
ingest.get("/admin/ingest/feeds", async (c) => {
  const db = c.env.DB;
  const counts = (await db.prepare("SELECT feed_id, status, COUNT(*) AS n FROM feed_paper GROUP BY feed_id, status").all<{ feed_id: string; status: string; n: number }>()).results;
  return c.json({ feeds: await Promise.all(listFeeds().map(async (f) => {
    const s = await feedState(db, f.id);
    return { id: f.id, title: f.title, provider: f.provider, query: f.query, licences: f.licences, tasks: f.tasks, limits: f.limits,
      enabled: s.enabled === 1, auto_publish: s.auto_publish === 1, changed_by: s.changed_by, changed_at: s.changed_at,
      last_run_at: s.last_run_at, last_error: s.last_error, last_counts: s.last_counts ? JSON.parse(s.last_counts) : null,
      papers: Object.fromEntries(counts.filter((r) => r.feed_id === f.id).map((r) => [r.status, r.n])) };
  })) });
});

ingest.post("/admin/ingest/feeds/:id/settings", async (c) => {
  const feed = getFeed(c.req.param("id"));
  if (!feed) return err(c, 404, "unknown_feed");
  const b = await body(c, z.strictObject({ enabled: z.boolean(), auto_publish: z.boolean(), by: name }));
  if (!b) return err(c, 400, "invalid_body");
  await setFeed(c.env.DB, feed, b, Date.now());
  return c.json({ id: feed.id, enabled: b.enabled, auto_publish: b.enabled && b.auto_publish });
});

/** Run a feed now. Works while the feed is switched off, so it can be tried before it is scheduled. */
ingest.post("/admin/ingest/feeds/:id/run", async (c) => {
  const feed = getFeed(c.req.param("id"));
  if (!feed) return err(c, 404, "unknown_feed");
  const b = await body(c, z.strictObject({ by: name }));
  if (!b) return err(c, 400, "invalid_body");
  return gate(c, async () => c.json({ counts: await runFeed(liveCtx(c.env), feed, new URL(c.req.url).origin, b.by, 150_000) }));
});

ingest.get("/admin/ingest/feeds/:id/papers", async (c) => {
  const feed = getFeed(c.req.param("id"));
  if (!feed) return err(c, 404, "unknown_feed");
  const status = c.req.query("status") ?? "candidate";
  const rows = (await c.env.DB.prepare(
    `SELECT id, doi, title, journal, published, licence_spdx, licence_quote, licence_url, status, reasons, has_tables, found_at, decided_by, decided_at, task_ids
     FROM feed_paper WHERE feed_id=? AND status=? ORDER BY found_at DESC, id LIMIT 200`).bind(feed.id, status).all<Record<string, unknown>>()).results;
  return c.json({ papers: rows.map((r) => ({ ...r, reasons: JSON.parse(String(r.reasons)), task_ids: JSON.parse(String(r.task_ids)) })) });
});

ingest.get("/admin/ingest/papers/:id/text", async (c) => {
  const p = await loadPaper(c.env.DB, c.req.param("id"));
  const obj = p?.text_key ? await c.env.ARTIFACTS.get(p.text_key) : null;
  if (!obj) return err(c, 404, "no_text");
  return new Response(obj.body, { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
});

ingest.post("/admin/ingest/papers/:id/:action{approve|reject|withdraw}", async (c) => {
  const b = await body(c, z.strictObject({ by: name }));
  if (!b) return err(c, 400, "invalid_body");
  const id = c.req.param("id");
  if (c.req.param("action") === "approve") {
    const r = await publishPaper(c.env, new URL(c.req.url).origin, id, b.by, Date.now());
    return r.blockers.length ? err(c, 409, "cannot_publish", { blockers: r.blockers }) : c.json(r);
  }
  const r = await dropPaper(c.env, id, b.by, Date.now());
  return r ? c.json(r) : err(c, 409, "nothing_to_do");
});
