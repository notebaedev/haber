// Reviewable export: manifest.json, records.jsonl, task-candidates.jsonl, attributions.json and
// the quality report, written under a private R2 prefix. Output is a pure function of the catalog
// (sorted, no wall-clock values), so exporting the same run twice gives byte-identical files.
import type { ImportManifest, IngestionTask, NormalizedRecord, SourceConfig } from "@haber/schema";
import { APPROVAL_POLICY_VERSION, licenceView, type EvidenceRow } from "./licensing";
import { storeStream } from "./net";
import type { ArtState, ChunkStat, RunRow, RunState } from "./pipeline";
import { sha256Hex, type Ctx } from "./util";

export const PUBLIC_FILES = ["manifest.json", "records.jsonl", "task-candidates.jsonl", "attributions.json", "quality-report.json", "quality-report.md"] as const;
export const exportPrefix = (runId: string): string => `ingest/exports/${runId}/`;
const enc = new TextEncoder();

/** A paged D1 query as a byte stream of JSON lines. */
function lines<T extends { id: string }>(page: (after: string) => Promise<T[]>, render: (row: T) => string | null, size: number): ReadableStream<Uint8Array> {
  let after = "", done = false;
  return new ReadableStream({
    async pull(controller) {
      // Keep paging until there is something to enqueue: a pull that enqueues nothing is not called again.
      while (!done) {
        const rows = await page(after);
        if (rows.length < size) done = true;
        if (rows.length) after = rows[rows.length - 1]!.id;
        const text = rows.map(render).filter((l): l is string => l !== null).map((l) => `${l}\n`).join("");
        if (text) { controller.enqueue(enc.encode(text)); break; }
      }
      if (done) controller.close();
    },
  });
}

const tally = async (db: D1Database, sql: string, runId: string): Promise<Record<string, number>> =>
  Object.fromEntries((await db.prepare(sql).bind(runId).all<{ k: string; n: number }>()).results.map((r) => [r.k ?? "none", r.n]));

export async function runCounts(db: D1Database, runId: string, state: RunState): Promise<{ counts: Record<string, number>; skipped: Record<string, number>; warnings: Record<string, number> }> {
  const skipped: Record<string, number> = {}, warnings: Record<string, number> = {};
  let seen = 0, malformed = 0;
  for (const c of Object.values(state.chunks ?? {}) as ChunkStat[]) {
    seen += c.seen; malformed += c.malformed;
    for (const [k, n] of Object.entries(c.skipped)) skipped[k] = (skipped[k] ?? 0) + n;
    for (const [k, n] of Object.entries(c.warnings)) warnings[k] = (warnings[k] ?? 0) + n;
  }
  const one = async (sql: string): Promise<number> => (await db.prepare(sql).bind(runId).first<{ n: number }>())?.n ?? 0;
  return { skipped, warnings, counts: {
    artifacts: (state.artifacts ?? []).length, source_records_seen: seen, malformed_records: malformed,
    skipped_by_adapter: Object.values(skipped).reduce((a, b) => a + b, 0),
    normalized: await one("SELECT COUNT(*) AS n FROM normalized_record WHERE run_id=?"),
    screened: await one("SELECT COUNT(*) AS n FROM screening_decision WHERE run_id=?"),
    duplicate_records: await one("SELECT COUNT(DISTINCT record_id) AS n FROM duplicate_group WHERE run_id=? AND canonical=0"),
    task_candidates: await one("SELECT COUNT(*) AS n FROM task_candidate WHERE run_id=?"),
  } };
}

export async function buildExport(ctx: Ctx, cfg: SourceConfig, run: RunRow, state: RunState): Promise<string> {
  const db = ctx.env.DB, bucket = ctx.env.ARTIFACTS, prefix = exportPrefix(run.id);
  const outputs: ImportManifest["outputs"] = {};
  const put = async (name: string, body: ReadableStream<Uint8Array> | string): Promise<void> => {
    const stream = typeof body === "string" ? new Blob([body]).stream() : body;
    const s = await storeStream(bucket, prefix + name, stream, 2 * 1024 ** 3, { run: run.id });
    outputs[name] = { sha256: s.sha256, bytes: s.size };
  };

  // Public records: in-scope records only, with their screening result and relations merged in.
  // `private` (source paragraphs, held-out answers) is never selected here.
  await put("records.jsonl", lines(async (after) => (await db.prepare(
    `SELECT n.id, n.doc, s.status, s.reasons, s.policy,
       (SELECT d.id FROM duplicate_group d WHERE d.run_id=n.run_id AND d.record_id=n.id ORDER BY d.kind LIMIT 1) AS dup,
       (SELECT d2.record_id FROM duplicate_group d JOIN duplicate_group d2 ON d2.run_id=d.run_id AND d2.id=d.id AND d2.canonical=1
          WHERE d.run_id=n.run_id AND d.record_id=n.id AND d.canonical=0 ORDER BY d.kind LIMIT 1) AS dup_of,
       (SELECT json_group_array(r.id) FROM (SELECT id FROM record_relationship WHERE run_id=n.run_id AND record_id=n.id ORDER BY id) r) AS rels
     FROM normalized_record n JOIN screening_decision s ON s.record_id=n.id
     WHERE n.run_id=? AND n.id>? AND s.status='eligible' ORDER BY n.id LIMIT 200`).bind(run.id, after)
    .all<{ id: string; doc: string; status: "eligible"; reasons: string; policy: string; dup: string | null; dup_of: string | null; rels: string }>()).results,
  (row) => {
    const r = JSON.parse(row.doc) as NormalizedRecord;
    r.screening = { status: row.status, reasons: JSON.parse(row.reasons) as string[], policy: row.policy };
    r.relations = { duplicate_group: row.dup, duplicate_of: row.dup_of, relationships: JSON.parse(row.rels) as string[] };
    return JSON.stringify(r);
  }, 200));

  // Candidates without the answer column.
  await put("task-candidates.jsonl", lines(async (after) => (await db.prepare("SELECT id, doc FROM task_candidate WHERE run_id=? AND id>? ORDER BY id LIMIT 200").bind(run.id, after)
    .all<{ id: string; doc: string }>()).results, (row) => JSON.stringify(JSON.parse(row.doc) as IngestionTask), 200));

  const { counts, skipped, warnings } = await runCounts(db, run.id, state);
  const screening = await tally(db, "SELECT status AS k, COUNT(*) AS n FROM screening_decision WHERE run_id=? GROUP BY status", run.id);
  const exclusion = await tally(db, "SELECT j.value AS k, COUNT(*) AS n FROM screening_decision s, json_each(s.reasons) j WHERE s.run_id=? GROUP BY j.value", run.id);
  const duplicates = await tally(db, "SELECT kind AS k, COUNT(DISTINCT id) AS n FROM duplicate_group WHERE run_id=? GROUP BY kind", run.id);
  const relationships = await tally(db, "SELECT kind AS k, COUNT(DISTINCT id) AS n FROM record_relationship WHERE run_id=? GROUP BY kind", run.id);
  const candidates = await tally(db, "SELECT kind || ':' || json_extract(doc,'$.input_mode') AS k, COUNT(*) AS n FROM task_candidate WHERE run_id=? GROUP BY 1", run.id);
  const flags = await tally(db, "SELECT j.value AS k, COUNT(*) AS n FROM normalized_record r, json_each(r.flags) j WHERE r.run_id=? GROUP BY j.value", run.id);
  const outcomes = await tally(db, "SELECT json_extract(doc,'$.outcomes.status') AS k, COUNT(*) AS n FROM normalized_record WHERE run_id=? GROUP BY 1", run.id);
  const splitRows = (await db.prepare(
    `SELECT n.split AS k, COUNT(*) AS original, SUM(CASE WHEN s.status='eligible' THEN 1 ELSE 0 END) AS retained
     FROM normalized_record n LEFT JOIN screening_decision s ON s.record_id=n.id WHERE n.run_id=? AND n.split IS NOT NULL GROUP BY n.split`).bind(run.id)
    .all<{ k: string; original: number; retained: number }>()).results;
  const splits = Object.fromEntries(splitRows.map((r) => [r.k, { original: r.original, retained: r.retained }]));

  // Licence state per artifact that fed this run, re-read now rather than trusted from the run's start.
  const licence: ImportManifest["licence"] = [];
  const blockers = new Set<string>();
  if (run.private_review) blockers.add("private_review_run");
  const arts: ArtState[] = state.artifacts ?? [];
  for (const key of arts.some((a) => a.doi) ? arts.map((a) => a.doi ?? "*") : ["*"]) {
    const v = await licenceView(db, cfg, key);
    const ev = v.approval ? await db.prepare("SELECT * FROM license_evidence WHERE id=?").bind(v.approval.evidence_id).first<EvidenceRow>() : null;
    if (!v.publishAllowed) for (const b of v.blockers.length ? v.blockers : [`licence_${v.state}`]) blockers.add(b);
    licence.push({ source: cfg.id, artifact: key, state: v.state, spdx: v.spdx, scope: v.approval?.scope ?? cfg.licensing.scope, evidence_sha256: ev?.evidence_sha256 ?? null, evidence_url: ev?.evidence_url ?? null,
      approval_id: v.approval?.id ?? null, reviewer: v.approval?.reviewer ?? null, approved_at: v.approval?.approved_at ?? null, policy_version: APPROVAL_POLICY_VERSION });
  }
  const rel = await db.prepare("SELECT version, dataset_doi, advertised_records, observed_records FROM source_release WHERE id=?").bind(cfg.id)
    .first<{ version: string | null; dataset_doi: string | null; advertised_records: number | null; observed_records: number | null }>();
  if (splitRows.some((r) => r.original !== r.retained)) counts.benchmark_membership_changed = 1;

  await put("attributions.json", `${JSON.stringify({
    sources: [{ id: cfg.id, title: cfg.title, dataset_doi: rel?.dataset_doi ?? null, paper_doi: cfg.identity.paper_doi ?? null, landing_url: cfg.access.landing_url, version: rel?.version ?? null,
      licence: licence.map((l) => ({ artifact: l.artifact, spdx: l.spdx, scope: l.scope, evidence_url: l.evidence_url })),
      changes: "Records were parsed, normalised and filtered by the haber ingestion pipeline. Original values are kept in raw_* fields." }],
  }, null, 1)}\n`);

  const report = {
    run: run.id, source: cfg.id, versions: JSON.parse(run.versions) as Record<string, string>, private_review: run.private_review === 1,
    record_counts: { advertised: rel?.advertised_records ?? null, observed: rel?.observed_records ?? counts.source_records_seen }, counts, skipped_by_adapter: skipped, adapter_warnings: warnings,
    screening, screening_reasons: exclusion, quality_flags: flags, reported_outcomes: outcomes, duplicates, relationships, task_candidates: candidates,
    benchmark_splits: splits, publication: { eligible: blockers.size === 0, blockers: [...blockers].sort() }, notes: state.notes ?? [],
    caveats: [
      "Screening places records inside or outside this task pool's scope. It is not a safety certification.",
      "No imported record is a trusted ground-truth label. A generated equation is not evidence that a synthesis succeeded, and an unreported impurity is not evidence of purity.",
      "Related records are leads to investigate, not contradictions.",
    ],
  };
  await put("quality-report.json", `${JSON.stringify(report, null, 1)}\n`);
  const table = (title: string, o: Record<string, unknown>): string => `### ${title}\n\n${Object.keys(o).length ? `| | |\n|---|---|\n${Object.entries(o).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `| ${k} | ${JSON.stringify(v)} |`).join("\n")}` : "None."}\n`;
  await put("quality-report.md", [
    `# Ingestion report: ${cfg.id}\n\nRun \`${run.id}\`${run.private_review ? " (private review: not publishable)" : ""}. Publication: ${blockers.size ? `blocked (${[...blockers].sort().join(", ")})` : "eligible"}.\n`,
    table("Record counts", { advertised: report.record_counts.advertised, observed: report.record_counts.observed, ...counts }), table("Skipped by the adapter", skipped), table("Adapter warnings", warnings),
    table("Screening", screening), table("Screening reasons", exclusion), table("Quality flags", flags), table("Reported outcomes", outcomes),
    table("Duplicate groups", duplicates), table("Relationships", relationships), table("Task candidates", candidates), table("Benchmark splits", splits),
    `### Caveats\n\n${report.caveats.map((c) => `- ${c}`).join("\n")}\n`,
  ].join("\n"));

  const body: Omit<ImportManifest, "id" | "outputs"> = {
    schema_version: 1, run_id: run.id,
    source_releases: [{ id: cfg.id, title: cfg.title, dataset_doi: rel?.dataset_doi ?? null, version: rel?.version ?? null,
      artifacts: await Promise.all(arts.map(async (a) => ({ name: a.name, size: a.size, sha256: a.sha256,
        publisher_checksum: (await db.prepare("SELECT publisher_checksum AS c FROM downloaded_artifact WHERE id=?").bind(`${cfg.id}:${a.id}`).first<{ c: string | null }>())?.c ?? null }))) }],
    licence, versions: report.versions, counts, screening, exclusion_reasons: exclusion, duplicates, relationships, task_candidates: candidates,
    ...(splitRows.length ? { benchmark_splits: splits } : {}), private_review: run.private_review === 1, publication: report.publication,
  };
  const id = `x-${(await sha256Hex(JSON.stringify({ body, outputs }))).slice(0, 16)}`;
  const manifest = `${JSON.stringify({ id, ...body, outputs }, null, 1)}\n`;
  await bucket.put(prefix + "manifest.json", manifest);
  await db.prepare(
    `INSERT INTO export_manifest (id, run_id, source_id, manifest_sha256, r2_prefix, eligible, status, created_at) VALUES (?,?,?,?,?,?, 'built', ?)
     ON CONFLICT(id) DO UPDATE SET manifest_sha256=excluded.manifest_sha256, eligible=excluded.eligible`)
    .bind(id, run.id, cfg.id, await sha256Hex(manifest), prefix, blockers.size === 0 ? 1 : 0, ctx.now()).run();
  return id;
}
