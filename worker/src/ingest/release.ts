// Release lookup. File URLs come from the repository's own API for a pinned release, or from
// links reviewed into the source config. Nothing is guessed and "latest" is never followed.
import type { SourceConfig } from "@haber/schema";
import { articleFingerprint, invalidateApprovals, recordEvidence, toSpdx } from "./licensing";
import { fetchMetadata } from "./net";
import { arr, canonical, IngestError, isObj, sha256Hex, str, type Ctx } from "./util";

export interface Artifact { id: string; name: string; url: string; size: number | null; checksum: string | null; selected: boolean; skip_reason?: string; doi?: string }
export interface ReleaseListing {
  artifacts: Artifact[];
  version: string | null;
  doi: string | null;
  licence: { spdx: string | null; scope: string; quotation: string; url: string } | null;
  notes: string[];
  fingerprint: string;
}

const enc = encodeURIComponent;

function select(cfg: SourceConfig, a: Omit<Artifact, "selected">): Artifact {
  const sel = cfg.access.file_selection;
  const byName = sel.names?.includes(a.name) ?? false;
  const byExt = sel.extensions?.some((e) => a.name.toLowerCase().endsWith(e)) ?? false;
  if (!byName && !byExt && !a.doi) return { ...a, selected: false, skip_reason: "not_selected" };
  if (a.size !== null && a.size > cfg.limits.max_download_bytes) return { ...a, selected: false, skip_reason: "exceeds_download_limit" };
  if (/\.(zip|tar|tgz|tar\.gz|7z|rar|xz|bz2)$/i.test(a.name)) return { ...a, selected: false, skip_reason: "archive_format_not_supported" };
  if (/\.(pkl|pickle|pt|pth|h5|ckpt|joblib|npy|npz|ipynb|py|sh|exe|xlsm)$/i.test(a.name)) return { ...a, selected: false, skip_reason: "executable_or_model_artifact" };
  return { ...a, selected: true };
}

type Found = Omit<ReleaseListing, "fingerprint" | "artifacts"> & { artifacts: Omit<Artifact, "selected">[]; raw?: Uint8Array };

async function figshare(ctx: Ctx, cfg: SourceConfig): Promise<Found> {
  const { record_id, version } = cfg.identity;
  if (!record_id || typeof version !== "number") throw new IngestError("release_not_pinned", "figshare sources need record_id and version");
  const url = `https://api.figshare.com/v2/articles/${enc(record_id)}/versions/${version}`;
  const { json, bytes } = await fetchMetadata(ctx, url, cfg.access.allowed_hosts);
  if (!isObj(json) || json.version !== version) throw new IngestError("identity_mismatch", "repository returned a different version");
  const lic = isObj(json.license) ? json.license : {};
  const spdx = toSpdx(lic.url) ?? toSpdx(lic.name);
  return {
    version: String(version), doi: str(json.doi), raw: bytes,
    licence: { spdx, scope: "dataset", quotation: JSON.stringify({ license: json.license ?? null }), url },
    notes: spdx ? [] : ["The repository API states no licence for this record."],
    artifacts: arr(json.files).filter(isObj).map((f) => ({
      id: String(f.id), name: String(f.name), url: String(f.download_url), size: typeof f.size === "number" ? f.size : null,
      checksum: str(f.supplied_md5) ?? str(f.computed_md5) ? `md5:${str(f.supplied_md5) ?? str(f.computed_md5)}` : null,
    })),
  };
}

async function zenodo(ctx: Ctx, cfg: SourceConfig): Promise<Found> {
  if (!cfg.identity.record_id) throw new IngestError("release_not_pinned");
  // A Zenodo record id names one immutable version; the concept DOI is never followed.
  const url = `https://zenodo.org/api/records/${enc(cfg.identity.record_id)}`;
  const { json, bytes } = await fetchMetadata(ctx, url, cfg.access.allowed_hosts);
  if (!isObj(json) || String(json.id) !== cfg.identity.record_id) throw new IngestError("identity_mismatch");
  const md = isObj(json.metadata) ? json.metadata : {};
  const lic = isObj(md.license) ? md.license : {};
  const spdx = toSpdx(lic.id) ?? toSpdx(lic.url);
  return {
    version: str(md.version), doi: str(json.doi), raw: bytes,
    licence: { spdx, scope: "dataset", quotation: JSON.stringify({ license: md.license ?? null }), url },
    notes: [],
    artifacts: arr(json.files).filter(isObj).map((f) => ({
      id: String(f.id), name: String(f.key), url: String(isObj(f.links) ? f.links.self : ""), size: typeof f.size === "number" ? f.size : null, checksum: str(f.checksum),
    })),
  };
}

async function dryad(ctx: Ctx, cfg: SourceConfig): Promise<Found> {
  if (!cfg.identity.record_id) throw new IngestError("release_not_pinned");
  const base = "https://datadryad.org";
  const url = `${base}/api/v2/datasets/${enc(cfg.identity.record_id)}`;
  const { json, bytes } = await fetchMetadata(ctx, url, cfg.access.allowed_hosts);
  if (!isObj(json)) throw new IngestError("identity_mismatch");
  const version = String(json.versionNumber ?? "");
  if (cfg.identity.version !== undefined && version !== String(cfg.identity.version)) {
    throw new IngestError("version_changed", `pinned ${cfg.identity.version}, repository now serves ${version}`);
  }
  const links = isObj(json._links) ? json._links : {};
  const vHref = isObj(links["stash:version"]) ? str(links["stash:version"].href) : null;
  if (!vHref || !vHref.startsWith("/api/v2/versions/")) throw new IngestError("identity_mismatch", "no version link");
  const files = await fetchMetadata(ctx, `${base}${vHref}/files`, cfg.access.allowed_hosts);
  const list = isObj(files.json) && isObj(files.json._embedded) ? arr(files.json._embedded["stash:files"]) : [];
  const spdx = toSpdx(json.license);
  return {
    version, doi: str(json.identifier)?.replace(/^doi:/, "") ?? null, raw: bytes,
    licence: { spdx, scope: "dataset", quotation: JSON.stringify({ license: json.license ?? null }), url },
    notes: [],
    artifacts: list.filter(isObj).map((f) => {
      const dl = isObj(f._links) && isObj(f._links["stash:download"]) ? str(f._links["stash:download"].href) : null;
      return { id: dl ?? String(f.path), name: String(f.path), url: dl ? `${base}${dl}` : "", size: typeof f.size === "number" ? f.size : null,
        checksum: str(f.digest) && f.digestType === "sha-256" ? `sha256:${f.digest}` : null };
    }),
  };
}

async function github(ctx: Ctx, cfg: SourceConfig): Promise<Found> {
  const { repo, ref } = cfg.identity;
  if (!repo) throw new IngestError("release_not_pinned");
  if (!ref) {
    // Without a pinned commit nothing is listed: a branch name could change under an approval.
    return { version: null, doi: null, licence: null, artifacts: [], notes: ["No commit is pinned for this repository, so no files are listed and nothing can be fetched."] };
  }
  const api = `https://api.github.com/repos/${repo}`;
  const lic = await fetchMetadata(ctx, `${api}/license?ref=${ref}`, cfg.access.allowed_hosts).catch((e) => { if (e instanceof IngestError && e.code === "metadata_unavailable") return null; throw e; });
  const spdxId = lic && isObj(lic.json) && isObj(lic.json.license) ? str(lic.json.license.spdx_id) : null;
  const artifacts: Found["artifacts"] = [];
  for (const p of cfg.access.file_selection.paths ?? []) {
    const { json } = await fetchMetadata(ctx, `${api}/contents/${p.split("/").map(enc).join("/")}?ref=${ref}`, cfg.access.allowed_hosts);
    if (isObj(json) && json.type === "file") artifacts.push({ id: String(json.sha), name: String(json.path), url: String(json.download_url), size: typeof json.size === "number" ? json.size : null, checksum: null });
  }
  return {
    version: ref, doi: null, raw: lic?.bytes, artifacts,
    // A repository licence file covers the code. It is recorded as code-scope evidence and can never approve a dataset.
    licence: { spdx: toSpdx(spdxId), scope: "code", quotation: JSON.stringify({ license: lic && isObj(lic.json) ? lic.json.license : null }), url: `${api}/license?ref=${ref}` },
    notes: ["The repository licence applies to code. A data licence must be evidenced separately."],
  };
}

async function manifest(cfg: SourceConfig): Promise<Found> {
  const artifacts = await Promise.all((cfg.access.articles ?? []).map(async (a) => ({
    id: (await articleFingerprint(a.doi, a.url)).slice(0, 16), name: `${a.doi.replace(/[^A-Za-z0-9.]+/g, "_")}.fulltext`, url: a.url, size: null, checksum: null, doi: a.doi.toLowerCase(),
  })));
  return { version: null, doi: null, licence: null, artifacts, notes: artifacts.length ? ["Each article needs its own licence evidence and approval."] : ["The article manifest is empty."] };
}

export async function discover(ctx: Ctx, cfg: SourceConfig): Promise<ReleaseListing> {
  const repo = cfg.identity.repository;
  const found = repo === "figshare" ? await figshare(ctx, cfg) : repo === "zenodo" ? await zenodo(ctx, cfg) : repo === "dryad" ? await dryad(ctx, cfg)
    : repo === "github" ? await github(ctx, cfg) : await manifest(cfg);
  const pinnedDoi = cfg.identity.dataset_doi?.toLowerCase();
  if (pinnedDoi && found.doi && found.doi.toLowerCase() !== pinnedDoi) throw new IngestError("identity_mismatch", `expected DOI ${pinnedDoi}, repository returned ${found.doi}`);
  const artifacts = found.artifacts.map((a) => select(cfg, a)).sort((a, b) => a.name.localeCompare(b.name));
  const fingerprint = await sha256Hex(canonical({ v: found.version, files: artifacts.map((a) => [a.id, a.name, a.size, a.checksum]) }));
  const db = ctx.env.DB;
  const prev = await db.prepare("SELECT artifact_fingerprint AS f FROM source_release WHERE id=?").bind(cfg.id).first<{ f: string | null }>();
  // An approval covers exactly what was reviewed. If the release's files differ now, it no longer applies.
  if (prev?.f && prev.f !== fingerprint && repo !== "manifest") await invalidateApprovals(db, cfg.id, "artifact_changed");
  if (found.licence && found.raw) {
    await recordEvidence(db, { source_id: cfg.id, artifact: "*", origin: "repository_metadata", spdx: found.licence.spdx, licence_version: found.licence.spdx?.match(/\d\.\d$/)?.[0] ?? null,
      quotation: found.licence.quotation.slice(0, 2000), evidence_url: found.licence.url, retrieved_at: ctx.now(), evidence_sha256: await sha256Hex(found.raw), scope: found.licence.scope, recorded_by: null });
  }
  const d: ReleaseListing = { artifacts, version: found.version, doi: found.doi, licence: found.licence, notes: found.notes, fingerprint };
  await db.prepare(
    `INSERT INTO source_release (id, title, repository, version, dataset_doi, discovered_at, artifact_fingerprint, licence_observed, advertised_records, listing)
     VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title, version=excluded.version, dataset_doi=excluded.dataset_doi,
       discovered_at=excluded.discovered_at, artifact_fingerprint=excluded.artifact_fingerprint, licence_observed=excluded.licence_observed,
       advertised_records=excluded.advertised_records, listing=excluded.listing`)
    .bind(cfg.id, cfg.title, repo, found.version, found.doi ?? cfg.identity.dataset_doi ?? null, ctx.now(), fingerprint, found.licence?.spdx ?? null, cfg.advertised?.records ?? null, JSON.stringify(d)).run();
  return d;
}

export async function lastDiscovery(db: D1Database, sourceId: string): Promise<ReleaseListing | null> {
  const r = await db.prepare("SELECT listing FROM source_release WHERE id=?").bind(sourceId).first<{ listing: string | null }>();
  return r?.listing ? (JSON.parse(r.listing) as ReleaseListing) : null;
}
