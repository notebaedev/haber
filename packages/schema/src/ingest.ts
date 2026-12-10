// Source-ingestion contracts (docs/ingestion.md). JSON Schema copies are generated into
// packages/schema/schemas/ by scripts/build_campaigns.mjs.
import { z } from "zod";
const ID_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/; // same as types.ts (kept local so this file loads standalone)

export const LICENCE_STATES = ["pending_review", "approved", "restricted", "unknown", "denied"] as const;
export type LicenceState = (typeof LICENCE_STATES)[number];
export const LICENCE_SCOPES = ["dataset", "article", "code", "supplementary"] as const;
export const ADAPTERS = ["ceder_solid_state", "ceder_solution", "ceder_impurities", "synthesis_similarity", "concrete_scc", "papers"] as const;
export const REPOSITORIES = ["figshare", "zenodo", "dryad", "github", "manifest"] as const;
export const RECORD_KINDS = ["recipe", "mixture", "phase_outcome", "benchmark_example", "paper"] as const;
export const OUTCOME_STATES = ["explicit_purity_report", "reported_impurity", "reported_unreacted_precursor", "reported_failure", "not_reported", "ambiguous"] as const;
export const SCREEN_STATES = ["eligible", "excluded", "needs_review"] as const;
export const INGEST_TASK_KINDS = ["audit", "extract_recipe", "reconcile", "retrodict"] as const; // each is a member of TASK_KINDS (tested)
export const RELATIONSHIP_KINDS = ["same_target", "same_precursor_set", "same_reported_procedure", "different_reported_outcome", "possible_duplicate"] as const;

const SOURCE_ID = /^[a-z0-9][a-z0-9-]{0,59}$/;
const host = z.string().regex(/^(\*\.)?[a-z0-9.-]+$/);

export const SourceConfig = z.strictObject({
  id: z.string().regex(SOURCE_ID),
  title: z.string().min(1).max(200),
  adapter: z.enum(ADAPTERS),
  identity: z.strictObject({
    paper_doi: z.string().max(120).optional(),
    dataset_doi: z.string().max(120).optional(),
    repository: z.enum(REPOSITORIES),
    record_id: z.string().max(80).optional(),
    /** A pinned release. Figshare sources without one are discovered but never fetched. */
    version: z.union([z.number().int().positive(), z.string().max(40)]).optional(),
    repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).optional(),
    /** GitHub sources must pin a full commit SHA. */
    ref: z.string().regex(/^[a-f0-9]{40}$/).optional(),
  }),
  access: z.strictObject({
    landing_url: z.url().max(400),
    allowed_hosts: z.array(host).min(1).max(20),
    file_selection: z.strictObject({
      extensions: z.array(z.string().regex(/^\.[a-z0-9.]+$/)).optional(),
      names: z.array(z.string().max(200)).optional(),
      paths: z.array(z.string().max(300)).optional(),
    }),
    /** Curated full-text manifest (papers adapter). Every article needs its own licence approval. */
    articles: z.array(z.strictObject({
      doi: z.string().min(5).max(120),
      url: z.url().max(400),
      declared_spdx: z.string().max(40).nullable(),
      title: z.string().max(300).optional(),
    })).max(500).optional(),
  }),
  licensing: z.strictObject({
    /** The repo can only hold a source back; `approved` exists only as a recorded review in the catalog. */
    status: z.enum(["pending_review", "restricted", "denied"]),
    declared_spdx: z.string().max(40).nullable(),
    scope: z.enum(LICENCE_SCOPES),
    note: z.string().max(400).optional(),
  }),
  limits: z.strictObject({
    max_download_bytes: z.number().int().positive(),
    max_unpacked_bytes: z.number().int().positive(),
    max_records: z.number().int().positive(),
  }),
  screening: z.strictObject({ policy: z.string().regex(SOURCE_ID), reject_unknown_route: z.boolean() }),
  tasks: z.strictObject({
    enabled: z.array(z.enum(INGEST_TASK_KINDS)),
    /** Which campaign each kind of candidate is offered to. */
    campaigns: z.partialRecord(z.enum(INGEST_TASK_KINDS), z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/)),
    max_candidates_per_kind: z.number().int().positive().max(100_000).optional(),
  }),
  advertised: z.strictObject({ records: z.number().int().positive().optional(), note: z.string().max(300).optional() }).optional(),
  adapter_options: z.record(z.string(), z.unknown()).optional(),
});
export type SourceConfig = z.infer<typeof SourceConfig>;

export const Quantity = z.object({
  role: z.enum(["stoichiometric_coefficient", "batch_mass", "concentration", "mixture_fraction", "temperature", "time", "property", "other"]),
  raw_value: z.string().nullable(),
  raw_unit: z.string().nullable(),
  normalized_value: z.number().nullable(),
  normalized_min: z.number().nullable().optional(),
  normalized_max: z.number().nullable().optional(),
  comparator: z.enum(["<", "<=", ">", ">=", "~"]).nullable().optional(),
  uncertainty: z.number().nullable().optional(),
  normalized_unit: z.string().nullable(),
  normalization_status: z.enum(["normalized", "unresolved", "absent"]),
  source_pointer: z.string(),
  label: z.string().optional(),
  origin: z.enum(["reported", "calculated", "source_generated"]).optional(),
});
export type Quantity = z.infer<typeof Quantity>;

export const Material = z.object({
  raw: z.string(),
  formula: z.string().nullable(),
  formula_status: z.enum(["parsed", "variable", "unparsed", "absent"]),
  name: z.string().nullable().optional(),
  elements: z.array(z.string()),
  /** Phase identity is only ever what the source states; a formula does not establish a phase. */
  phase_identity: z.enum(["source_reported", "unresolved"]),
  phase: z.string().nullable().optional(),
  /** A database mapping supplied by the source. A mapping, not an observed structure. */
  structure_mapping: z.object({ database: z.string(), id: z.string() }).nullable().optional(),
  amount: Quantity.nullable().optional(),
  source_pointer: z.string(),
});
export type Material = z.infer<typeof Material>;

export const Operation = z.object({
  index: z.number().int().min(0),
  type: z.enum(["start", "mix", "heat", "dry", "shape", "quench", "cool", "wash", "filter", "age", "other"]),
  raw_type: z.string().nullable(),
  raw_token: z.string().nullable().optional(),
  conditions: z.array(Quantity),
  atmosphere: z.array(z.string()),
  media: z.array(z.string()).optional(),
  source_pointer: z.string(),
});
export type Operation = z.infer<typeof Operation>;

export const NormalizedRecord = z.object({
  id: z.string().regex(/^r-[a-f0-9]{20}$/),
  schema_version: z.literal(1),
  source_release_id: z.string(),
  source_artifact_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  source_pointer: z.string(),
  source_native_id: z.string().nullable(),
  paper_doi: z.string().nullable(),
  kind: z.enum(RECORD_KINDS),
  synthesis_type: z.object({ raw: z.string().nullable(), route: z.string() }),
  targets: z.array(Material),
  precursors: z.array(Material),
  quantities: z.array(Quantity),
  operations: z.array(Operation),
  operation_order: z.enum(["reported", "ambiguous", "absent"]),
  conditions: z.array(Quantity),
  outcomes: z.object({
    status: z.enum(OUTCOME_STATES),
    phases: z.array(z.string()),
    impurities: z.array(z.string()),
    scope: z.enum(["reaction", "paper"]).optional(),
    notes: z.string().nullable().optional(),
  }),
  /** Equations are kept apart from observations: a balanced equation is not evidence of success. */
  equations: z.array(z.object({ raw: z.string(), origin: z.enum(["source_generated", "reported"]), source_pointer: z.string() })),
  citations: z.array(z.object({ doi: z.string() })),
  licence_refs: z.array(z.object({ source: z.string(), spdx: z.string().nullable(), scope: z.string(), approval_id: z.string().nullable() })),
  provenance: z.array(z.object({ source: z.string(), artifact: z.string(), artifact_sha256: z.string(), pointer: z.string(), adapter: z.string() })),
  quality_flags: z.array(z.string()),
  screening: z.object({ status: z.enum(SCREEN_STATES), reasons: z.array(z.string()), policy: z.string() }).optional(),
  relations: z.object({ duplicate_group: z.string().nullable(), duplicate_of: z.string().nullable(), relationships: z.array(z.string()) }).optional(),
  benchmark: z.object({ split: z.string(), original_id: z.string().nullable() }).optional(),
  extra: z.record(z.string(), z.unknown()).optional(),
});
export type NormalizedRecord = z.infer<typeof NormalizedRecord>;

export const IngestionTask = z.object({
  id: z.string().regex(ID_RE),
  schema_version: z.literal(1),
  kind: z.enum(INGEST_TASK_KINDS),
  campaign: z.string(),
  title: z.string().min(1).max(120),
  hazard_class: z.union([z.literal(0), z.literal(1)]),
  difficulty: z.number().int().min(1).max(5),
  /** bundled: the input is redistributable text; external_lookup: the agent finds the source by DOI itself. */
  input_mode: z.enum(["bundled", "external_lookup"]),
  source_text: z.string().min(20).max(200_000),
  record_ids: z.array(z.string()),
  reasons: z.array(z.string()),
  evaluation: z.object({ answers: z.literal("held_out"), note: z.string() }).optional(),
});
export type IngestionTask = z.infer<typeof IngestionTask>;

const sha = z.string().regex(/^[a-f0-9]{64}$/);
export const ImportManifest = z.object({
  id: z.string().regex(/^x-[a-f0-9]{16}$/),
  schema_version: z.literal(1),
  run_id: z.string(),
  source_releases: z.array(z.object({
    id: z.string(), title: z.string(), dataset_doi: z.string().nullable(), version: z.string().nullable(),
    artifacts: z.array(z.object({ name: z.string(), size: z.number(), sha256: sha, publisher_checksum: z.string().nullable() })),
  })),
  licence: z.array(z.object({
    source: z.string(), artifact: z.string(), state: z.enum(LICENCE_STATES), spdx: z.string().nullable(), scope: z.string(),
    evidence_sha256: z.string().nullable(), evidence_url: z.string().nullable(), approval_id: z.string().nullable(),
    reviewer: z.string().nullable(), approved_at: z.number().nullable(), policy_version: z.string(),
  })),
  versions: z.record(z.string(), z.string()),
  counts: z.record(z.string(), z.number()),
  screening: z.record(z.string(), z.number()),
  exclusion_reasons: z.record(z.string(), z.number()),
  duplicates: z.record(z.string(), z.number()),
  relationships: z.record(z.string(), z.number()),
  task_candidates: z.record(z.string(), z.number()),
  benchmark_splits: z.record(z.string(), z.object({ original: z.number(), retained: z.number() })).optional(),
  private_review: z.boolean(),
  publication: z.object({ eligible: z.boolean(), blockers: z.array(z.string()) }),
  outputs: z.record(z.string(), z.object({ sha256: sha, bytes: z.number() })),
});
export type ImportManifest = z.infer<typeof ImportManifest>;

// --- Paper feeds: a standing search for newly published open-access articles. ---
/** Licences a feed may accept. Both allow redistribution of the text with attribution. */
export const FEED_LICENCES = ["CC-BY-4.0", "CC-BY-3.0", "CC0-1.0"] as const;
export const PaperFeed = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  title: z.string().min(1).max(120),
  provider: z.literal("europepmc"),
  /** Search terms in the provider's query language. Open-access, full-text, licence and date filters are added by the desk. */
  query: z.string().min(3).max(1000),
  licences: z.array(z.enum(FEED_LICENCES)).min(1),
  /** Which campaign gets which kind of task for each accepted article. */
  tasks: z.strictObject({ extract_recipe: z.string().optional(), audit: z.string().optional() }),
  screening: z.strictObject({ policy: z.string() }),
  limits: z.strictObject({
    every_hours: z.number().int().min(1).max(24 * 30).default(24),
    lookback_days: z.number().int().min(1).max(365).default(30),
    max_new_per_run: z.number().int().min(1).max(25).default(10),
    max_article_bytes: z.number().int().min(10_000).max(8_000_000).default(3_000_000),
  }),
});
export type PaperFeed = z.infer<typeof PaperFeed>;
export const FEED_PAPER_STATUSES = ["candidate", "published", "rejected", "excluded", "skipped", "withdrawn"] as const;
