// The ingestion run: discover -> fetch -> scan -> normalize -> screen -> dedupe -> tasks -> export.
// Each stage is a function of (run, cursor) that does a bounded amount of work and is safe to
// repeat, so the Workflow in workflow.ts can retry or resume any step without duplicating rows.
import type { NormalizedRecord, SourceConfig } from "@haber/schema";
import { ADAPTERS, type Parsed } from "./adapters";
import { discover, lastDiscovery, type Artifact } from "./release";
import { buildExport } from "./export";
import { invalidateApprovals, licenceView } from "./licensing";
import { guardedFetch, readBounded, storeStream } from "./net";
import { keysFor, NORMALIZATION_VERSION, qualityFlags, recordId } from "./normalize";
import { getSource, scopePolicy } from "./registry";
import { ElementScanner, parseFragment } from "./scan";
import { policyVersion, screenRecord } from "./screen";
import { buildRelationshipTasks, buildTasks, TASKS_VERSION } from "./tasks";
import { IngestError, inChunks, type Ctx } from "./util";

export const STAGES = ["discover", "fetch", "scan", "normalize", "screen", "dedupe", "tasks", "export"] as const;
export type Stage = (typeof STAGES)[number];
export type Cursor = number | string | null;
export const PIPELINE_VERSION = "pipeline-1";
const CHUNK = 400;
const FILE_ADAPTER_MAX = 64 * 1024 * 1024;

export interface ArtState { id: string; name: string; key: string; sha256: string; size: number; doi?: string; offsets?: number[]; total?: number }
export interface ChunkStat { seen: number; kept: number; malformed: number; skipped: Record<string, number>; warnings: Record<string, number> }
export interface RunState { artifacts: ArtState[]; chunks: Record<string, ChunkStat>; export_id?: string; notes?: string[] }
export interface RunRow { id: string; source_id: string; status: string; stage: string; private_review: number; started_by: string | null; versions: string; counts: string; state: string; error: string | null; started_at: number; ended_at: number | null }

export async function createRun(ctx: Ctx, cfg: SourceConfig, opts: { privateReview: boolean; startedBy: string }): Promise<string> {
  const id = `run-${cfg.id}-${ctx.now().toString(36)}`;
  const versions = { pipeline: PIPELINE_VERSION, adapter: ADAPTERS[cfg.adapter].version, normalization: NORMALIZATION_VERSION, screening: policyVersion(scopePolicy(cfg.screening.policy)!), tasks: TASKS_VERSION };
  await ctx.env.DB.prepare("INSERT INTO ingestion_run (id, source_id, status, stage, private_review, started_by, versions, started_at) VALUES (?,?, 'queued', 'discover', ?,?,?,?)")
    .bind(id, cfg.id, opts.privateReview ? 1 : 0, opts.startedBy, JSON.stringify(versions), ctx.now()).run();
  return id;
}

export const loadRun = (db: D1Database, id: string): Promise<RunRow | null> => db.prepare("SELECT * FROM ingestion_run WHERE id=?").bind(id).first<RunRow>();
const saveState = (db: D1Database, id: string, state: RunState): Promise<unknown> => db.prepare("UPDATE ingestion_run SET state=? WHERE id=?").bind(JSON.stringify(state), id).run();

export async function finishRun(ctx: Ctx, runId: string, error?: string): Promise<void> {
  await ctx.env.DB.prepare("UPDATE ingestion_run SET status=?, error=?, ended_at=? WHERE id=?").bind(error ? "failed" : "succeeded", error?.slice(0, 500) ?? null, ctx.now(), runId).run();
}

/** One bounded unit of work. Returns the cursor for the next call, or null when the stage is finished. */
export async function stageStep(ctx: Ctx, runId: string, stage: Stage, cursor: Cursor): Promise<Cursor> {
  const db = ctx.env.DB;
  const run = await loadRun(db, runId);
  if (!run) throw new IngestError("unknown_run", runId);
  const cfg = getSource(run.source_id);
  if (!cfg) throw new IngestError("unknown_source", run.source_id);
  const state = JSON.parse(run.state) as RunState;
  state.artifacts ??= []; state.chunks ??= {};
  await db.prepare("UPDATE ingestion_run SET status='running', stage=? WHERE id=?").bind(stage, runId).run();
  const priv = run.private_review === 1;

  switch (stage) {
    case "discover": {
      const d = await discover(ctx, cfg);
      const view = await licenceView(db, cfg);
      // A private-review run may fetch a source that is not approved, so a reviewer can look at it.
      // Its results stay in the catalog and can never be published. A denied source is never fetched.
      if (view.state === "denied") throw new IngestError("licence_gate", "source is denied");
      if (!priv && cfg.identity.repository !== "manifest" && !view.fetchAllowed) throw new IngestError("licence_gate", `licence is ${view.state} (${view.blockers.join(", ")})`);
      state.notes = d.notes;
      await saveState(db, runId, state);
      return null;
    }
    case "fetch": {
      const selected = await fetchable(ctx, cfg, priv);
      const i = Number(cursor);
      const a = selected[i];
      if (!a) {
        if (i === 0) throw new IngestError("no_fetchable_artifacts", "nothing in this release is selected, within limits and licence-approved");
        return null;
      }
      state.artifacts[i] = await fetchArtifact(ctx, cfg, a);
      state.artifacts.length = Math.max(state.artifacts.length, i + 1);
      await saveState(db, runId, state);
      return i + 1 < selected.length ? i + 1 : null;
    }
    case "scan": {
      const i = Number(cursor);
      const art = state.artifacts[i];
      if (!art) return null;
      if (ADAPTERS[cfg.adapter].mode === "elements") {
        const obj = await ctx.env.ARTIFACTS.get(art.key);
        if (!obj) throw new IngestError("artifact_missing", art.name);
        const scanner = new ElementScanner();
        const offsets: number[] = [];
        let total = 0, end = 0;
        const reader = obj.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          scanner.feed(value, (s, e) => { if (total % CHUNK === 0) offsets.push(s); total++; end = e; });
          if (total > cfg.limits.max_records) { await reader.cancel(); throw new IngestError("too_many_records", `more than ${cfg.limits.max_records}`); }
        }
        if (total === 0) throw new IngestError("no_records_found", `${art.name} has no top-level record array`);
        offsets.push(end);
        art.offsets = offsets; art.total = total;
        await saveState(db, runId, state);
      }
      return i + 1 < state.artifacts.length ? i + 1 : null;
    }
    case "normalize": {
      const [ai, ci] = String(cursor === 0 ? "0:0" : cursor).split(":").map(Number) as [number, number];
      const art = state.artifacts[ai];
      if (!art) return null;
      const adapter = ADAPTERS[cfg.adapter];
      const actx = { cfg, artifact: { name: art.name, sha256: art.sha256, doi: art.doi } };
      let parsed: { p: Parsed; pointer: string }[], malformed = 0, more = false;
      if (adapter.mode === "elements") {
        const offs = art.offsets!;
        const obj = await ctx.env.ARTIFACTS.get(art.key, { range: { offset: offs[ci]!, length: offs[ci + 1]! - offs[ci]! } });
        if (!obj) throw new IngestError("artifact_missing", art.name);
        const frag = parseFragment(new Uint8Array(await obj.arrayBuffer()));
        malformed = frag.malformed;
        const prefix = typeof cfg.adapter_options?.array_pointer === "string" ? cfg.adapter_options.array_pointer : "";
        parsed = frag.values.map((v, j) => { const pointer = `${prefix}/${ci * CHUNK + j}`; return { p: v === undefined ? { skip: "malformed_json" } : adapter.parse(v, pointer, actx), pointer }; });
        more = ci + 2 < offs.length;
      } else {
        const obj = await ctx.env.ARTIFACTS.get(art.key);
        if (!obj) throw new IngestError("artifact_missing", art.name);
        const out = await adapter.parseFile(await readBounded(obj.body, FILE_ADAPTER_MAX), actx);
        if (out.length > cfg.limits.max_records) throw new IngestError("too_many_records", `more than ${cfg.limits.max_records}`);
        parsed = out.map((p) => ({ p, pointer: "draft" in p ? p.draft.source_pointer : "" }));
      }
      const view = await licenceView(db, cfg, art.doi ?? "*");
      const stat: ChunkStat = { seen: parsed.length, kept: 0, malformed, skipped: {}, warnings: {} };
      const stmts: D1PreparedStatement[] = [];
      for (const { p, pointer } of parsed) {
        if ("skip" in p) { stat.skipped[p.skip] = (stat.skipped[p.skip] ?? 0) + 1; continue; }
        for (const w of p.warnings ?? []) stat.warnings[w] = (stat.warnings[w] ?? 0) + 1;
        const { flags, ...draft } = p.draft;
        const rec: NormalizedRecord = {
          id: await recordId(cfg.id, art.sha256, pointer), schema_version: 1, source_release_id: cfg.id, source_artifact_sha256: art.sha256, ...draft,
          licence_refs: [{ source: cfg.id, spdx: view.spdx, scope: cfg.licensing.scope, approval_id: view.approval?.id ?? null }],
          provenance: [{ source: cfg.id, artifact: art.name, artifact_sha256: art.sha256, pointer, adapter: adapter.version }],
          quality_flags: qualityFlags(draft, flags),
        };
        const doc = JSON.stringify(rec);
        if (doc.length > 400_000) { stat.skipped.record_too_large = (stat.skipped.record_too_large ?? 0) + 1; continue; }
        const k = await keysFor(rec);
        stat.kept++;
        stmts.push(
          db.prepare(`INSERT OR REPLACE INTO normalized_record (id, run_id, source_id, kind, paper_doi, doc, private, fingerprint, content_key, target_key, tp_key, tpp_key, paper_proc_key, outcome_key, flags, split)
                      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
            .bind(rec.id, runId, cfg.id, rec.kind, rec.paper_doi, doc, p.private || p.answer !== undefined ? JSON.stringify({ ...p.private, ...(p.answer !== undefined ? { answer: p.answer } : {}) }) : null,
              k.fingerprint, k.content_key, k.target_key, k.tp_key, k.tpp_key, k.paper_proc_key, k.outcome_key, JSON.stringify(rec.quality_flags), rec.benchmark?.split ?? null),
          db.prepare("INSERT OR REPLACE INTO record_provenance (record_id, artifact_sha256, pointer, source_id, artifact_name, adapter_version, run_id) VALUES (?,?,?,?,?,?,?)")
            .bind(rec.id, art.sha256, pointer, cfg.id, art.name, adapter.version, runId));
      }
      await inChunks(stmts, 40, (c) => db.batch(c));
      state.chunks[`${ai}:${ci}`] = stat;
      await saveState(db, runId, state);
      if (more) return `${ai}:${ci + 1}`;
      return ai + 1 < state.artifacts.length ? `${ai + 1}:0` : null;
    }
    case "screen": {
      const after = cursor === 0 ? "" : String(cursor);
      const rows = (await db.prepare("SELECT id, doc, private FROM normalized_record WHERE run_id=? AND id>? ORDER BY id LIMIT 300").bind(runId, after).all<{ id: string; doc: string; private: string | null }>()).results;
      const now = ctx.now();
      await inChunks(rows.map((r) => {
        const priv2 = r.private ? (JSON.parse(r.private) as Record<string, unknown>) : null;
        // The held-out answer is screened too: an out-of-scope answer takes the example out of the pool.
        const rec = JSON.parse(r.doc) as NormalizedRecord;
        if (Array.isArray(priv2?.precursors) && rec.precursors.length === 0) rec.precursors = priv2.precursors as NormalizedRecord["precursors"];
        const d = screenRecord(rec, priv2, cfg);
        return db.prepare("INSERT OR REPLACE INTO screening_decision (record_id, run_id, status, reasons, policy, decided_at) VALUES (?,?,?,?,?,?)").bind(r.id, runId, d.status, JSON.stringify(d.reasons), d.policy, now);
      }), 50, (c) => db.batch(c));
      return rows.length === 300 ? rows[299]!.id : null;
    }
    case "dedupe": {
      await relate(db, runId);
      return null;
    }
    case "tasks": {
      if (cursor === "rel") { await buildRelationshipTasks(ctx, cfg, runId); return null; }
      const next = await buildTasks(ctx, cfg, runId, cursor === 0 ? "" : String(cursor));
      return next ?? "rel";
    }
    case "export": {
      state.export_id = await buildExport(ctx, cfg, run, state);
      await saveState(db, runId, state);
      return null;
    }
  }
}

/** Artifacts that may be fetched for this run. Papers are gated article by article. */
async function fetchable(ctx: Ctx, cfg: SourceConfig, priv: boolean): Promise<Artifact[]> {
  const d = await lastDiscovery(ctx.env.DB, cfg.id);
  const out: Artifact[] = [];
  for (const a of d?.artifacts ?? []) {
    if (!a.selected) continue;
    if (a.doi && !priv && !(await licenceView(ctx.env.DB, cfg, a.doi)).fetchAllowed) continue;
    out.push(a);
  }
  return out;
}

interface ArtifactRow { id: string; size: number; sha256: string; publisher_checksum: string | null; r2_key: string; unpacked_key: string | null }

async function fetchArtifact(ctx: Ctx, cfg: SourceConfig, a: Artifact): Promise<ArtState> {
  const db = ctx.env.DB, bucket = ctx.env.ARTIFACTS;
  const id = `${cfg.id}:${a.id}`;
  // Private prefix: no route serves anything under ingest/raw/.
  const key = `ingest/raw/${cfg.id}/${a.id.replace(/[^A-Za-z0-9._-]+/g, "_")}/${a.name.replace(/[^A-Za-z0-9._-]+/g, "_")}`;
  const prev = await db.prepare("SELECT id, size, sha256, publisher_checksum, r2_key, unpacked_key FROM downloaded_artifact WHERE id=?").bind(id).first<ArtifactRow>();
  let sha256 = prev?.sha256 ?? "", size = prev?.size ?? 0;
  const cached = prev !== null && prev.publisher_checksum === a.checksum && a.checksum !== null && (await bucket.head(key))?.size === prev.size;
  if (!cached) {
    const res = await guardedFetch(ctx, a.url, cfg.access.allowed_hosts, { timeoutMs: 20 * 60_000 });
    if (res.status === 429 || res.status >= 500) throw new Error(`download failed with HTTP ${res.status}`); // retried with backoff by the workflow
    if (!res.ok || !res.body) throw new IngestError("download_failed", `HTTP ${res.status} for ${a.name}`);
    const declared = Number(res.headers.get("Content-Length") ?? NaN);
    if (declared > cfg.limits.max_download_bytes) { await res.body.cancel(); throw new IngestError("size_limit_exceeded", `${a.name} is ${declared} bytes`); }
    const stored = await storeStream(bucket, key, res.body, cfg.limits.max_download_bytes, { source: cfg.id, artifact: a.id });
    const fail = async (e: Error): Promise<never> => { await bucket.delete(key); throw e; };
    // A short body is an interrupted transfer: retry. A checksum mismatch on a complete body is not.
    if (a.size !== null && stored.size < a.size) await fail(new Error(`interrupted download: ${stored.size} of ${a.size} bytes`));
    if (a.size !== null && stored.size !== a.size) await fail(new IngestError("size_mismatch", `${a.name}: expected ${a.size} bytes, got ${stored.size}`));
    const [alg, want] = (a.checksum ?? "").split(":");
    if (want && ((alg === "md5" && stored.md5 !== want.toLowerCase()) || (alg === "sha256" && stored.sha256 !== want.toLowerCase()))) await fail(new IngestError("checksum_mismatch", a.name));
    if (prev && prev.sha256 !== stored.sha256) {
      // Same artifact identity, different bytes: whatever was approved is not what is being served now.
      await invalidateApprovals(db, cfg.id, "artifact_changed");
      await fail(new IngestError("artifact_changed", `${a.name} no longer matches the reviewed copy; licence approval was invalidated`));
    }
    sha256 = stored.sha256; size = stored.size;
  }
  let parseKey = key, unpackedSize: number | null = null;
  if (/\.gz$/i.test(a.name)) {
    parseKey = `${key}.unpacked`;
    const head = cached ? await bucket.head(parseKey) : null;
    if (head) unpackedSize = head.size;
    else {
      const obj = await bucket.get(key);
      if (!obj) throw new IngestError("artifact_missing", a.name);
      // The limit applies to bytes coming out of the decompressor, so a small bomb cannot expand past it.
      unpackedSize = (await storeStream(bucket, parseKey, obj.body.pipeThrough(new DecompressionStream("gzip")), cfg.limits.max_unpacked_bytes)).size;
    }
  }
  await db.prepare(
    `INSERT INTO downloaded_artifact (id, source_id, name, url, size, sha256, publisher_checksum, r2_key, unpacked_key, unpacked_size, fetched_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET size=excluded.size, sha256=excluded.sha256, publisher_checksum=excluded.publisher_checksum, unpacked_key=excluded.unpacked_key,
       unpacked_size=excluded.unpacked_size, fetched_at=excluded.fetched_at`)
    .bind(id, cfg.id, a.name, a.url.split("?")[0], size, sha256, a.checksum, key, parseKey === key ? null : parseKey, unpackedSize, ctx.now()).run();
  return { id: a.id, name: a.name, key: parseKey, sha256, size, ...(a.doi ? { doi: a.doi } : {}) };
}

/**
 * Duplicate groups and relationships, computed in SQL over the grouping keys.
 * Only two things are duplicates: identical records, and the same procedure reported twice in one
 * paper. Similar chemistry in different papers is a relationship and nothing is ever removed.
 */
async function relate(db: D1Database, runId: string): Promise<void> {
  const live = `SELECT * FROM normalized_record n WHERE n.run_id=?1 AND NOT EXISTS
    (SELECT 1 FROM duplicate_group d WHERE d.run_id=?1 AND d.record_id=n.id AND d.kind='exact' AND d.canonical=0)`;
  const paper = "COALESCE(paper_doi, id)";
  const rel = (kind: string, prefix: string, key: string, having: string, where = "1=1"): D1PreparedStatement => db.prepare(
    `WITH live AS (${live}) INSERT INTO record_relationship (id, run_id, kind, record_id)
     SELECT '${prefix}-'||${key}, ?1, '${kind}', id FROM live WHERE ${key} IS NOT NULL AND ${where}
       AND ${key} IN (SELECT ${key} FROM live WHERE ${key} IS NOT NULL AND ${where} GROUP BY ${key} HAVING ${having})`).bind(runId);
  await db.batch([
    db.prepare("DELETE FROM duplicate_group WHERE run_id=?1").bind(runId),
    db.prepare("DELETE FROM record_relationship WHERE run_id=?1").bind(runId),
    db.prepare(`INSERT INTO duplicate_group (id, run_id, kind, record_id, canonical)
      SELECT 'dx-'||fingerprint, ?1, 'exact', id, CASE WHEN id = MIN(id) OVER (PARTITION BY fingerprint) THEN 1 ELSE 0 END FROM normalized_record
      WHERE run_id=?1 AND fingerprint IN (SELECT fingerprint FROM normalized_record WHERE run_id=?1 GROUP BY fingerprint HAVING COUNT(*)>1)`).bind(runId),
    db.prepare(`WITH live AS (${live}) INSERT INTO duplicate_group (id, run_id, kind, record_id, canonical)
      SELECT 'dp-'||paper_proc_key, ?1, 'same_paper_procedure', id, CASE WHEN id = MIN(id) OVER (PARTITION BY paper_proc_key) THEN 1 ELSE 0 END FROM live
      WHERE paper_proc_key IN (SELECT paper_proc_key FROM live WHERE paper_proc_key IS NOT NULL GROUP BY paper_proc_key HAVING COUNT(*)>1)`).bind(runId),
    rel("same_target", "st", "target_key", `COUNT(DISTINCT ${paper})>1`),
    rel("same_precursor_set", "sp", "tp_key", `COUNT(DISTINCT ${paper})>1`),
    rel("same_reported_procedure", "sr", "tpp_key", `COUNT(DISTINCT ${paper})>1`),
    // Needs two papers that each state an outcome, and the stated outcomes differ. Sharing a target and precursors is not enough.
    rel("different_reported_outcome", "do", "tp_key", `COUNT(DISTINCT ${paper})>1 AND COUNT(DISTINCT outcome_key)>1`, "outcome_key IS NOT NULL"),
    rel("possible_duplicate", "pd", "content_key", "COUNT(*)>1 AND COUNT(DISTINCT fingerprint)>1"),
  ]);
}

/** Run every stage in-process. Used by tests and local runs; production goes through the Workflow. */
export async function runPipeline(ctx: Ctx, runId: string): Promise<void> {
  try {
    for (const stage of STAGES) {
      let cursor: Cursor = 0;
      while (cursor !== null) cursor = await stageStep(ctx, runId, stage, cursor);
    }
    await finishRun(ctx, runId);
  } catch (e) {
    await finishRun(ctx, runId, e instanceof Error ? e.message : String(e));
    throw e;
  }
}
