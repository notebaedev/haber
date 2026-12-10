// Licence gate. Nothing here can be bypassed by a request flag: publication requires an active
// approval bound to the exact artifacts that were reviewed.
import type { LicenceState, SourceConfig } from "@haber/schema";
import { IngestError, sha256Hex } from "./util";

export const APPROVAL_POLICY_VERSION = "licence-policy-1";

const CC = /creativecommons\.org\/(licenses|publicdomain)\/([a-z-]+)\/(\d\.\d)/i;
/** Normalise a licence name, id or URL to an SPDX id. Unknown input stays unknown (null). */
export function toSpdx(v: unknown): string | null {
  if (typeof v !== "string" || !v.trim()) return null;
  const s = v.trim();
  const m = CC.exec(s);
  if (m) return m[2]!.toLowerCase() === "zero" ? `CC0-${m[3]}` : `CC-${m[2]!.toUpperCase()}-${m[3]}`;
  const spdxUrl = /spdx\.org\/licenses\/([A-Za-z0-9.+-]+?)(?:\.html)?$/.exec(s);
  const id = (spdxUrl ? spdxUrl[1]! : s).replace(/\s+/g, "-").toUpperCase();
  if (/^CC0(-1\.0)?$/.test(id)) return "CC0-1.0";
  if (/^CC-BY(-(NC|ND|SA))*-\d\.\d$/.test(id)) return id;
  if (/^(MIT|APACHE-2\.0|BSD-[23]-CLAUSE|ODBL-1\.0|PDDL-1\.0)$/.test(id)) return id === "APACHE-2.0" ? "Apache-2.0" : id === "ODBL-1.0" ? "ODbL-1.0" : id.replace("CLAUSE", "Clause");
  return null;
}

export type LicenceClass = "eligible" | "noncommercial" | "no_derivatives" | "manual" | "missing";
export function licenceClass(spdx: string | null): LicenceClass {
  if (!spdx) return "missing";
  if (/-ND(-|$)/.test(spdx)) return "no_derivatives";
  if (/-NC(-|$)/.test(spdx)) return "noncommercial";
  if (spdx === "CC0-1.0" || /^CC-BY-\d\.\d$/.test(spdx)) return "eligible";
  return "manual";
}

export interface EvidenceRow { id: string; source_id: string; artifact: string; origin: string; spdx: string | null; licence_version: string | null; quotation: string | null; evidence_url: string; retrieved_at: number; evidence_sha256: string; scope: string; recorded_by: string | null }
export interface ApprovalRow { id: string; source_id: string; artifact: string; evidence_id: string; spdx: string; scope: string; artifact_fingerprint: string; reviewer: string; approved_at: number; policy_version: string; status: string; invalid_reason: string | null }

export interface LicenceView {
  state: LicenceState;
  spdx: string | null;
  blockers: string[];
  approval: ApprovalRow | null;
  /** Bulk data may be fetched for a normal run. */
  fetchAllowed: boolean;
  /** Derived records and tasks may be published. */
  publishAllowed: boolean;
}

export async function recordEvidence(db: D1Database, e: Omit<EvidenceRow, "id">): Promise<string> {
  const id = `ev-${(await sha256Hex(`${e.source_id}|${e.artifact}|${e.origin}|${e.evidence_sha256}|${e.spdx}|${e.scope}`)).slice(0, 16)}`;
  await db.prepare(
    `INSERT INTO license_evidence (id, source_id, artifact, origin, spdx, licence_version, quotation, evidence_url, retrieved_at, evidence_sha256, scope, recorded_by)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET retrieved_at=excluded.retrieved_at`)
    .bind(id, e.source_id, e.artifact, e.origin, e.spdx, e.licence_version, e.quotation, e.evidence_url, e.retrieved_at, e.evidence_sha256, e.scope, e.recorded_by).run();
  return id;
}

const fingerprintOf = async (db: D1Database, sourceId: string): Promise<string | null> =>
  (await db.prepare("SELECT artifact_fingerprint AS f FROM source_release WHERE id=?").bind(sourceId).first<{ f: string | null }>())?.f ?? null;

/** Per-article fingerprint for the papers adapter: an approval covers one DOI at one URL. */
export const articleFingerprint = (doi: string, url: string): Promise<string> => sha256Hex(`article|${doi.toLowerCase()}|${url}`);

async function boundFingerprint(db: D1Database, cfg: SourceConfig, artifact: string): Promise<string | null> {
  if (artifact === "*") return fingerprintOf(db, cfg.id);
  const a = cfg.access.articles?.find((x) => x.doi.toLowerCase() === artifact.toLowerCase());
  return a ? articleFingerprint(a.doi, a.url) : null;
}

export async function licenceView(db: D1Database, cfg: SourceConfig, artifact = "*"): Promise<LicenceView> {
  const out = (state: LicenceState, spdx: string | null, blockers: string[], approval: ApprovalRow | null = null): LicenceView =>
    ({ state, spdx, blockers, approval, fetchAllowed: approval !== null && state !== "denied" && state !== "unknown", publishAllowed: state === "approved" && blockers.length === 0 });
  if (cfg.licensing.status === "denied") return out("denied", cfg.licensing.declared_spdx, ["source_denied"]);

  const approval = await db.prepare("SELECT * FROM license_approval WHERE source_id=? AND artifact=? AND status='active' ORDER BY approved_at DESC LIMIT 1")
    .bind(cfg.id, artifact).first<ApprovalRow>();
  const observed = await db.prepare("SELECT spdx FROM license_evidence WHERE source_id=? AND artifact=? AND origin='repository_metadata' ORDER BY retrieved_at DESC LIMIT 1")
    .bind(cfg.id, artifact).first<{ spdx: string | null }>();
  const current = await boundFingerprint(db, cfg, artifact);

  if (approval) {
    if (approval.policy_version !== APPROVAL_POLICY_VERSION) return out("pending_review", approval.spdx, ["approval_policy_outdated"]);
    if (!current || approval.artifact_fingerprint !== current) return out("unknown", approval.spdx, ["approved_artifact_changed"]);
    if (observed?.spdx && observed.spdx !== approval.spdx) return out("unknown", approval.spdx, ["licence_ambiguous"]);
    const cls = licenceClass(approval.spdx);
    if (cls === "no_derivatives") return out("restricted", approval.spdx, ["no_derivatives"], approval);
    if (cls === "noncommercial") return out("restricted", approval.spdx, ["noncommercial"], approval);
    if (cls !== "eligible") return out("pending_review", approval.spdx, ["licence_needs_manual_policy"], approval);
    if (cfg.licensing.status === "restricted") return out("restricted", approval.spdx, ["source_marked_restricted"], approval);
    return out("approved", approval.spdx, [], approval);
  }
  const declared = cfg.licensing.declared_spdx;
  if (observed?.spdx && declared && observed.spdx !== declared) return out("unknown", null, ["licence_ambiguous"]);
  const spdx = observed?.spdx ?? null;
  if (cfg.licensing.status === "restricted") return out("restricted", spdx ?? declared, ["source_marked_restricted", "not_approved"]);
  if (!observed) return out("unknown", declared, [cfg.identity.repository === "manifest" ? "each_article_needs_its_own_approval" : "repository_not_checked_yet", "not_approved"]);
  if (!spdx) return out("unknown", declared, ["licence_not_stated_by_repository", "not_approved"]);
  return out("pending_review", spdx, ["not_approved"]);
}

/** Record a reviewer's approval. Bound to the artifacts seen when the repository was last checked. */
export async function approve(db: D1Database, cfg: SourceConfig, a: { evidence_id: string; reviewer: string; artifact: string }, now: number): Promise<ApprovalRow> {
  if (cfg.licensing.status === "denied") throw new IngestError("source_denied");
  const ev = await db.prepare("SELECT * FROM license_evidence WHERE id=? AND source_id=? AND artifact=?").bind(a.evidence_id, cfg.id, a.artifact).first<EvidenceRow>();
  if (!ev) throw new IngestError("unknown_evidence");
  if (!ev.spdx || !ev.quotation || licenceClass(ev.spdx) === "missing") throw new IngestError("evidence_incomplete", "evidence needs a licence identifier and the exact quotation");
  if (ev.scope !== cfg.licensing.scope) throw new IngestError("scope_mismatch", `evidence covers ${ev.scope}; the source needs ${cfg.licensing.scope}`);
  const observed = await db.prepare("SELECT spdx FROM license_evidence WHERE source_id=? AND artifact=? AND origin='repository_metadata' ORDER BY retrieved_at DESC LIMIT 1")
    .bind(cfg.id, a.artifact).first<{ spdx: string | null }>();
  if (observed?.spdx && observed.spdx !== ev.spdx) throw new IngestError("licence_ambiguous", `repository states ${observed.spdx}, evidence states ${ev.spdx}`);
  const fp = await boundFingerprint(db, cfg, a.artifact);
  if (!fp) throw new IngestError("not_discovered", "check the repository first so the approval can be bound to the artifacts");
  const row: ApprovalRow = {
    id: `ap-${(await sha256Hex(`${cfg.id}|${a.artifact}|${ev.id}|${fp}|${a.reviewer}|${now}`)).slice(0, 16)}`, source_id: cfg.id, artifact: a.artifact, evidence_id: ev.id,
    spdx: ev.spdx, scope: ev.scope, artifact_fingerprint: fp, reviewer: a.reviewer, approved_at: now, policy_version: APPROVAL_POLICY_VERSION, status: "active", invalid_reason: null,
  };
  await db.batch([
    db.prepare("UPDATE license_approval SET status='revoked', invalid_reason='superseded' WHERE source_id=? AND artifact=? AND status='active'").bind(cfg.id, a.artifact),
    db.prepare(`INSERT INTO license_approval (id, source_id, artifact, evidence_id, spdx, scope, artifact_fingerprint, reviewer, approved_at, policy_version, status)
                VALUES (?,?,?,?,?,?,?,?,?,?, 'active')`)
      .bind(row.id, row.source_id, row.artifact, row.evidence_id, row.spdx, row.scope, row.artifact_fingerprint, row.reviewer, row.approved_at, row.policy_version),
  ]);
  return row;
}

export async function invalidateApprovals(db: D1Database, sourceId: string, reason: string, status: "invalidated" | "revoked" = "invalidated"): Promise<number> {
  const r = await db.prepare("UPDATE license_approval SET status=?, invalid_reason=? WHERE source_id=? AND status='active'").bind(status, reason, sourceId).run();
  return r.meta.changes;
}
