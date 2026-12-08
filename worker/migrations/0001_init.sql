-- Global D1 index (architecture s5.1). Everything here is rebuildable from the repo and R2.
CREATE TABLE campaign (
  id            TEXT PRIMARY KEY,
  title         TEXT NOT NULL,
  hazard_class  INTEGER NOT NULL CHECK (hazard_class IN (0,1,2,3)),
  status        TEXT NOT NULL CHECK (status IN ('draft','open','paused','closed')),
  config_hash   TEXT NOT NULL,
  updated_at    INTEGER NOT NULL
);

CREATE TABLE contributor (
  github_login  TEXT PRIMARY KEY,           -- stored lower-case
  github_id     INTEGER UNIQUE NOT NULL,
  first_seen    INTEGER NOT NULL,
  points        INTEGER NOT NULL DEFAULT 0,
  strikes       INTEGER NOT NULL DEFAULT 0,
  suspended     INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE task (
  id            TEXT PRIMARY KEY,
  campaign_id   TEXT NOT NULL REFERENCES campaign(id),
  kind          TEXT NOT NULL,
  title         TEXT,
  input_ref     TEXT NOT NULL,
  hazard_class  INTEGER NOT NULL CHECK (hazard_class IN (0,1,2,3)),
  difficulty    INTEGER NOT NULL DEFAULT 1,
  status        TEXT NOT NULL CHECK (status IN ('open','in_progress','done','retired')),
  created_at    INTEGER NOT NULL
);
CREATE INDEX idx_task_campaign_status ON task(campaign_id, status);

CREATE TABLE submission (
  id            TEXT PRIMARY KEY,           -- pr<number>-<artifact_hash>
  task_id       TEXT NOT NULL REFERENCES task(id),
  github_login  TEXT NOT NULL REFERENCES contributor(github_login),
  agent         TEXT, model TEXT,
  pr_number     INTEGER NOT NULL,
  pr_url        TEXT NOT NULL,
  artifact_hash TEXT NOT NULL,
  tier_reached  INTEGER NOT NULL DEFAULT -1,
  verdict       TEXT NOT NULL CHECK (verdict IN ('pending','accepted','rejected','fault','safety_rejected')),
  label         TEXT,
  created_at    INTEGER NOT NULL,
  decided_at    INTEGER
);
CREATE INDEX idx_sub_task ON submission(task_id);
CREATE INDEX idx_sub_user ON submission(github_login);
CREATE INDEX idx_sub_created ON submission(created_at);

CREATE TABLE claim (
  id             TEXT PRIMARY KEY,
  submission_id  TEXT NOT NULL REFERENCES submission(id),
  campaign_id    TEXT NOT NULL REFERENCES campaign(id),
  target         TEXT NOT NULL,
  summary        TEXT NOT NULL,
  structural_ok  INTEGER NOT NULL DEFAULT 0,
  balance_ok     INTEGER NOT NULL DEFAULT 0,
  citations_ok   INTEGER NOT NULL DEFAULT 0,
  recompute_ok   INTEGER NOT NULL DEFAULT 0,
  retro_score    REAL,
  novelty        TEXT CHECK (novelty IN ('unknown','known','novel_candidate')),
  lab_status     TEXT NOT NULL DEFAULT 'none'
                 CHECK (lab_status IN ('none','requested','in_test','confirmed','refuted','inconclusive')),
  replicated     INTEGER NOT NULL DEFAULT 0,
  baseline_id    TEXT,
  updated_at     INTEGER NOT NULL
);
CREATE INDEX idx_claim_campaign ON claim(campaign_id, updated_at);

CREATE TABLE dossier (
  id            TEXT PRIMARY KEY,
  claim_id      TEXT NOT NULL REFERENCES claim(id),
  hazard_class  INTEGER NOT NULL CHECK (hazard_class IN (0,1,2,3)),
  access        TEXT NOT NULL CHECK (access IN ('public','public_with_requirements','gated')),
  r2_key        TEXT NOT NULL,
  est_cost_usd  REAL, equipment TEXT, ppe TEXT, training TEXT,
  created_at    INTEGER NOT NULL
);

CREATE TABLE dossier_request (
  id            TEXT PRIMARY KEY,
  dossier_id    TEXT NOT NULL REFERENCES dossier(id),
  email_hash    TEXT NOT NULL,
  affiliation   TEXT NOT NULL,
  intended_use  TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('pending','approved','denied')),
  reviewed_by   TEXT, reviewed_at INTEGER, created_at INTEGER NOT NULL
);

CREATE TABLE lab_report (
  id            TEXT PRIMARY KEY,
  dossier_id    TEXT NOT NULL REFERENCES dossier(id),
  lab_name      TEXT NOT NULL,
  outcome       TEXT NOT NULL CHECK (outcome IN ('confirmed','refuted','inconclusive','not_attempted')),
  raw_data_key  TEXT,
  notes         TEXT,
  is_public     INTEGER NOT NULL DEFAULT 1,
  verified_by   TEXT, created_at INTEGER NOT NULL
);

CREATE TABLE leaderboard_snapshot (
  scope TEXT NOT NULL,
  dimension TEXT NOT NULL,
  key TEXT NOT NULL,
  score REAL NOT NULL,
  n INTEGER NOT NULL,
  computed_at INTEGER NOT NULL,
  PRIMARY KEY (scope, dimension, key)
);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, ref TEXT, detail TEXT
);

-- Webhook delivery-id dedupe (architecture s11). Rows older than a week are pruned by cron.
CREATE TABLE webhook_delivery (
  id TEXT PRIMARY KEY,
  ts INTEGER NOT NULL
);
