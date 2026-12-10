// Publishing an export: the only path from the ingestion catalog to live tasks. It re-checks the
// licence gate against the catalog as it is now, re-hashes every exported file, and creates tasks
// through the same function the admin "add task" form uses. There is no override parameter.
import { taskAllowedInCampaign, type ImportManifest, type IngestionTask } from "@haber/schema";
import type { Env } from "../env";
import { getCampaign, listCampaigns } from "../lib/campaigns";
import { audit, syncCampaigns } from "../lib/db";
import { createTaskWithSource } from "../lib/tasks";
import { licenceView } from "./licensing";
import { hashObject } from "./net";
import { getSource } from "./registry";
import { sha256Hex } from "./util";

export interface ExportRow { id: string; run_id: string; source_id: string; manifest_sha256: string; r2_prefix: string; eligible: number; status: string; created_at: number; published_at: number | null; published_by: string | null; withdrawn_at: number | null }
export const loadExport = (db: D1Database, id: string): Promise<ExportRow | null> => db.prepare("SELECT * FROM export_manifest WHERE id=?").bind(id).first<ExportRow>();

export async function loadManifest(env: Env, row: ExportRow): Promise<{ manifest: ImportManifest; intact: boolean }> {
  const text = await (await env.ARTIFACTS.get(`${row.r2_prefix}manifest.json`))?.text() ?? "";
  return { manifest: text ? (JSON.parse(text) as ImportManifest) : ({} as ImportManifest), intact: text !== "" && (await sha256Hex(text)) === row.manifest_sha256 };
}

/** Every reason this export may not be published right now. Empty means it may. */
export async function publicationBlockers(env: Env, row: ExportRow, verifyFiles: boolean): Promise<string[]> {
  const blockers = new Set<string>();
  const cfg = getSource(row.source_id);
  if (!cfg) return ["unknown_source"];
  if (row.status === "withdrawn") blockers.add("export_withdrawn");
  const { manifest, intact } = await loadManifest(env, row);
  if (!intact) return ["manifest_changed"];
  if (manifest.private_review) blockers.add("private_review_run");
  for (const b of manifest.publication.blockers) blockers.add(b);
  for (const l of manifest.licence) {
    const v = await licenceView(env.DB, cfg, l.artifact);
    if (!v.publishAllowed) for (const b of v.blockers.length ? v.blockers : [`licence_${v.state}`]) blockers.add(b);
    // The approval that the export was built under must still be the active one.
    else if (v.approval?.id !== l.approval_id) blockers.add("approval_changed_since_export");
  }
  if (!manifest.licence.length) blockers.add("no_licence_record");
  if (verifyFiles && blockers.size === 0) {
    for (const [name, want] of Object.entries(manifest.outputs)) {
      const got = await hashObject(env.ARTIFACTS, row.r2_prefix + name);
      if (!got || got.sha256 !== want.sha256 || got.size !== want.bytes) blockers.add(`checksum_mismatch:${name}`);
    }
  }
  return [...blockers].sort();
}

export interface PublishResult { export: string; dry_run: boolean; blockers: string[]; published: number; skipped: Record<string, number>; remaining: number }

export async function publishExport(env: Env, origin: string, row: ExportRow, opts: { confirm: boolean; kinds?: string[]; limit: number; actor: string }, now: number): Promise<PublishResult> {
  const db = env.DB;
  const blockers = await publicationBlockers(env, row, row.status === "built");
  const kinds = opts.kinds?.length ? opts.kinds : ["audit", "extract_recipe", "reconcile", "retrodict"];
  const marks = kinds.map(() => "?").join(",");
  // External-lookup candidates are never published: the agent contract (join.txt) and the verifier only know bundled sources.
  const where = `run_id=? AND status='candidate' AND kind IN (${marks}) AND json_extract(doc,'$.input_mode')='bundled'`;
  const remaining = async (): Promise<number> => (await db.prepare(`SELECT COUNT(*) AS n FROM task_candidate WHERE ${where}`).bind(row.run_id, ...kinds).first<{ n: number }>())?.n ?? 0;
  const result: PublishResult = { export: row.id, dry_run: !opts.confirm, blockers, published: 0, skipped: {}, remaining: await remaining() };
  if (blockers.length || !opts.confirm) return result;

  if (row.status === "built") {
    await db.batch([
      db.prepare("UPDATE export_manifest SET status='published', published_at=?, published_by=? WHERE id=? AND status='built'").bind(now, opts.actor, row.id),
      audit(db, opts.actor, "import_published", row.id, row.source_id),
    ]);
    await syncCampaigns(db, listCampaigns());
  }
  const rows = (await db.prepare(`SELECT id, doc FROM task_candidate WHERE ${where} ORDER BY id LIMIT ?`).bind(row.run_id, ...kinds, Math.min(Math.max(opts.limit, 1), 100)).all<{ id: string; doc: string }>()).results;
  const skip = (k: string): void => { result.skipped[k] = (result.skipped[k] ?? 0) + 1; };
  for (const r of rows) {
    const t = JSON.parse(r.doc) as IngestionTask;
    const campaign = getCampaign(t.campaign);
    if (!campaign || !taskAllowedInCampaign(t.hazard_class, t.kind, campaign)) { skip("not_allowed_in_campaign"); await db.prepare("UPDATE task_candidate SET status='withdrawn', export_id=? WHERE id=?").bind(row.id, r.id).run(); continue; }
    const made = await createTaskWithSource(env, origin, { id: t.id, campaign: t.campaign, kind: t.kind, title: t.title, hazard_class: t.hazard_class, difficulty: t.difficulty, source_text: t.source_text, import_id: row.id }, now);
    // Already a task (an earlier publish of the same work): mark it and move on, so repeating a publish never duplicates.
    if (!made.created) skip("already_a_task"); else result.published++;
    await db.prepare("UPDATE task_candidate SET status='published', export_id=? WHERE id=?").bind(row.id, r.id).run();
  }
  result.remaining = await remaining();
  return result;
}

/** Withdraw a release: its unsolved tasks are retired and its files stop being served. Catalog rows and R2 objects stay. */
export async function withdrawExport(env: Env, row: ExportRow, actor: string, now: number): Promise<{ retired: number; remaining: number }> {
  const db = env.DB;
  if (row.status !== "withdrawn") {
    await db.batch([
      db.prepare("UPDATE export_manifest SET status='withdrawn', withdrawn_at=? WHERE id=?").bind(now, row.id),
      db.prepare("UPDATE task_candidate SET status='withdrawn' WHERE export_id=? OR (run_id=? AND status='candidate')").bind(row.id, row.run_id),
      audit(db, actor, "import_withdrawn", row.id, row.source_id),
    ]);
  }
  const open = "import_id=? AND status IN ('open','in_progress')";
  const tasks = (await db.prepare(`SELECT id, campaign_id FROM task WHERE ${open} ORDER BY id LIMIT 200`).bind(row.id).all<{ id: string; campaign_id: string }>()).results;
  for (const t of tasks) {
    await db.prepare("UPDATE task SET status='retired' WHERE id=?").bind(t.id).run();
    await env.CAMPAIGN.get(env.CAMPAIGN.idFromName(t.campaign_id)).setStatus(t.id, "retired");
  }
  return { retired: tasks.length, remaining: (await db.prepare(`SELECT COUNT(*) AS n FROM task WHERE ${open}`).bind(row.id).first<{ n: number }>())?.n ?? 0 };
}
