-- Source-ingestion catalog (docs/ingestion.md). Ids are deterministic, so re-running a stage
-- or a whole run replaces rows instead of duplicating them.
CREATE TABLE source_release (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, repository TEXT NOT NULL, version TEXT, dataset_doi TEXT,
  discovered_at INTEGER, artifact_fingerprint TEXT, licence_observed TEXT, advertised_records INTEGER,
  observed_records INTEGER, listing TEXT
);
CREATE TABLE license_evidence (
  id TEXT PRIMARY KEY, source_id TEXT NOT NULL, artifact TEXT NOT NULL DEFAULT '*',
  origin TEXT NOT NULL CHECK (origin IN ('repository_metadata','reviewer')),
  spdx TEXT, licence_version TEXT, quotation TEXT, evidence_url TEXT NOT NULL, retrieved_at INTEGER NOT NULL,
  evidence_sha256 TEXT NOT NULL, scope TEXT NOT NULL, recorded_by TEXT
);
CREATE INDEX idx_evidence_source ON license_evidence(source_id, retrieved_at);
CREATE TABLE license_approval (
  id TEXT PRIMARY KEY, source_id TEXT NOT NULL, artifact TEXT NOT NULL DEFAULT '*', evidence_id TEXT NOT NULL REFERENCES license_evidence(id),
  spdx TEXT NOT NULL, scope TEXT NOT NULL, artifact_fingerprint TEXT NOT NULL, reviewer TEXT NOT NULL,
  approved_at INTEGER NOT NULL, policy_version TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active','invalidated','revoked')), invalid_reason TEXT
);
CREATE INDEX idx_approval_source ON license_approval(source_id, status);
CREATE TABLE downloaded_artifact (
  id TEXT PRIMARY KEY, source_id TEXT NOT NULL, name TEXT NOT NULL, url TEXT NOT NULL, size INTEGER NOT NULL,
  sha256 TEXT NOT NULL, publisher_checksum TEXT, etag TEXT, r2_key TEXT NOT NULL, unpacked_key TEXT, unpacked_size INTEGER,
  fetched_at INTEGER NOT NULL
);
CREATE TABLE ingestion_run (
  id TEXT PRIMARY KEY, source_id TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('queued','running','succeeded','failed')),
  stage TEXT NOT NULL, private_review INTEGER NOT NULL DEFAULT 0, started_by TEXT,
  versions TEXT NOT NULL, counts TEXT NOT NULL DEFAULT '{}', state TEXT NOT NULL DEFAULT '{}', error TEXT,
  started_at INTEGER NOT NULL, ended_at INTEGER
);
CREATE INDEX idx_run_source ON ingestion_run(source_id, started_at);
CREATE TABLE normalized_record (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL, source_id TEXT NOT NULL, kind TEXT NOT NULL, paper_doi TEXT,
  doc TEXT NOT NULL, private TEXT,
  fingerprint TEXT NOT NULL, content_key TEXT NOT NULL, target_key TEXT, tp_key TEXT, tpp_key TEXT, paper_proc_key TEXT, outcome_key TEXT,
  flags TEXT NOT NULL DEFAULT '[]', split TEXT
);
CREATE INDEX idx_record_run ON normalized_record(run_id, id);
CREATE INDEX idx_record_fp ON normalized_record(run_id, fingerprint);
CREATE INDEX idx_record_target ON normalized_record(run_id, target_key);
CREATE INDEX idx_record_tp ON normalized_record(run_id, tp_key);
CREATE TABLE record_provenance (
  record_id TEXT NOT NULL, artifact_sha256 TEXT NOT NULL, pointer TEXT NOT NULL, source_id TEXT NOT NULL,
  artifact_name TEXT NOT NULL, adapter_version TEXT NOT NULL, run_id TEXT NOT NULL,
  PRIMARY KEY (record_id, artifact_sha256, pointer)
);
CREATE TABLE screening_decision (
  record_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('eligible','excluded','needs_review')),
  reasons TEXT NOT NULL, policy TEXT NOT NULL, decided_at INTEGER NOT NULL
);
CREATE INDEX idx_screen_run ON screening_decision(run_id, status);
CREATE TABLE duplicate_group (
  id TEXT NOT NULL, run_id TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('exact','same_paper_procedure')),
  record_id TEXT NOT NULL, canonical INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (run_id, record_id, kind)
);
CREATE INDEX idx_dup_group ON duplicate_group(run_id, id);
CREATE TABLE record_relationship (
  id TEXT NOT NULL, run_id TEXT NOT NULL, kind TEXT NOT NULL, record_id TEXT NOT NULL, PRIMARY KEY (run_id, id, record_id)
);
CREATE INDEX idx_rel_record ON record_relationship(run_id, record_id);
CREATE TABLE task_candidate (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL, source_id TEXT NOT NULL, kind TEXT NOT NULL, campaign TEXT NOT NULL,
  doc TEXT NOT NULL, answer TEXT,
  status TEXT NOT NULL DEFAULT 'candidate' CHECK (status IN ('candidate','published','withdrawn')), export_id TEXT
);
CREATE INDEX idx_candidate_run ON task_candidate(run_id, kind, status);
CREATE TABLE export_manifest (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL, source_id TEXT NOT NULL, manifest_sha256 TEXT NOT NULL, r2_prefix TEXT NOT NULL,
  eligible INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('built','published','withdrawn')),
  created_at INTEGER NOT NULL, published_at INTEGER, published_by TEXT, withdrawn_at INTEGER
);
ALTER TABLE task ADD COLUMN import_id TEXT;
CREATE INDEX idx_task_import ON task(import_id);
