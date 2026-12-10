-- Paper feeds (worker/src/ingest/feeds.ts): standing searches that file new open-access
-- articles for the campaigns. Feed definitions live in sources/feeds/; this is their state.
CREATE TABLE paper_feed (
  id            TEXT PRIMARY KEY,
  enabled       INTEGER NOT NULL DEFAULT 0,
  auto_publish  INTEGER NOT NULL DEFAULT 0,   -- 1: accepted articles become tasks without a person approving each one
  changed_by    TEXT,
  changed_at    INTEGER,
  last_run_at   INTEGER,
  last_error    TEXT,
  last_counts   TEXT
);

CREATE TABLE feed_paper (
  id              TEXT PRIMARY KEY,           -- provider id, e.g. PMC1234567; one article is filed once
  feed_id         TEXT NOT NULL,
  doi             TEXT,
  title           TEXT,
  journal         TEXT,
  published       TEXT,
  licence_spdx    TEXT,
  licence_quote   TEXT,                       -- the licence statement as it appears in the article
  licence_url     TEXT,
  status          TEXT NOT NULL CHECK (status IN ('candidate','published','rejected','excluded','skipped','withdrawn')),
  reasons         TEXT NOT NULL DEFAULT '[]',
  text_key        TEXT,                       -- private R2 key; no route serves it until a task is made
  text_sha256     TEXT,
  has_tables      INTEGER NOT NULL DEFAULT 0,
  found_at        INTEGER NOT NULL,
  decided_by      TEXT,
  decided_at      INTEGER,
  task_ids        TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX idx_feed_paper ON feed_paper(feed_id, status, found_at);
