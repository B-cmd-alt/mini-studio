-- One file, applied on open. Every statement is idempotent.

CREATE TABLE IF NOT EXISTS asset (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL CHECK (kind IN ('image', 'video')),
  mime       TEXT NOT NULL,
  path       TEXT NOT NULL,
  sha256     TEXT NOT NULL UNIQUE,
  bytes      INTEGER NOT NULL,
  source     TEXT NOT NULL CHECK (source IN ('upload', 'generated')),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS project (
  id             TEXT PRIMARY KEY,
  title          TEXT NOT NULL,
  brief          TEXT NOT NULL,
  mode           TEXT NOT NULL CHECK (mode IN ('guide', 'auto')),
  style          TEXT NOT NULL,
  aspect_ratio   TEXT NOT NULL,
  resolution     TEXT NOT NULL,
  audio          INTEGER NOT NULL DEFAULT 0,
  image_model    TEXT NOT NULL,
  video_model    TEXT NOT NULL,
  budget_credits INTEGER NOT NULL DEFAULT 0,
  final_asset_id TEXT REFERENCES asset (id),
  final_hash     TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS script (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  version    INTEGER NOT NULL,
  text       TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (project_id, version)
);

CREATE TABLE IF NOT EXISTS character (
  id           TEXT PRIMARY KEY,
  project_id   TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  description  TEXT NOT NULL,
  ref_asset_id TEXT REFERENCES asset (id),
  ref_hash     TEXT,
  UNIQUE (project_id, name)
);

CREATE TABLE IF NOT EXISTS location (
  id           TEXT PRIMARY KEY,
  project_id   TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  description  TEXT NOT NULL,
  ref_asset_id TEXT REFERENCES asset (id),
  ref_hash     TEXT,
  UNIQUE (project_id, name)
);

CREATE TABLE IF NOT EXISTS shot (
  id                TEXT PRIMARY KEY,
  project_id        TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  idx               INTEGER NOT NULL,
  location_id       TEXT NOT NULL REFERENCES location (id),
  description       TEXT NOT NULL,
  camera            TEXT NOT NULL DEFAULT '',
  dialogue          TEXT NOT NULL DEFAULT '',
  duration_s        INTEGER NOT NULL,
  keyframe_asset_id TEXT REFERENCES asset (id),
  keyframe_hash     TEXT,
  clip_asset_id     TEXT REFERENCES asset (id),
  clip_hash         TEXT
);
CREATE INDEX IF NOT EXISTS shot_by_project ON shot (project_id, idx);

CREATE TABLE IF NOT EXISTS shot_character (
  shot_id      TEXT NOT NULL REFERENCES shot (id) ON DELETE CASCADE,
  character_id TEXT NOT NULL REFERENCES character (id) ON DELETE CASCADE,
  PRIMARY KEY (shot_id, character_id)
);

CREATE TABLE IF NOT EXISTS creation (
  id              TEXT PRIMARY KEY,
  project_id      TEXT REFERENCES project (id) ON DELETE SET NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('image', 'video')),
  model_id        TEXT NOT NULL,
  vendor          TEXT NOT NULL,
  params_json     TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'canceled')),
  vendor_job_id   TEXT,
  attempts        INTEGER NOT NULL DEFAULT 0,
  quoted_credits  INTEGER NOT NULL,
  cost_usd        REAL,
  asset_id        TEXT REFERENCES asset (id),
  error           TEXT,
  idempotency_key TEXT UNIQUE,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS creation_open ON creation (status) WHERE status IN ('queued', 'running');
CREATE INDEX IF NOT EXISTS creation_by_project ON creation (project_id);

CREATE TABLE IF NOT EXISTS credit_ledger (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  creation_id TEXT REFERENCES creation (id),
  type        TEXT NOT NULL CHECK (type IN ('grant', 'reserve', 'settle', 'refund')),
  amount      INTEGER NOT NULL,
  note        TEXT,
  created_at  TEXT NOT NULL
);
-- A creation is reserved once and closed once. These two indexes are what make
-- a retried settle or refund a no-op instead of a second charge.
CREATE UNIQUE INDEX IF NOT EXISTS ledger_one_reserve ON credit_ledger (creation_id) WHERE type = 'reserve';
CREATE UNIQUE INDEX IF NOT EXISTS ledger_one_close ON credit_ledger (creation_id) WHERE type IN ('settle', 'refund');

CREATE TABLE IF NOT EXISTS memory (
  scope      TEXT NOT NULL CHECK (scope IN ('user', 'project')),
  scope_id   TEXT NOT NULL,
  key        TEXT NOT NULL,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (scope, scope_id, key)
);

CREATE TABLE IF NOT EXISTS run (
  id         TEXT PRIMARY KEY,
  project_id TEXT REFERENCES project (id) ON DELETE SET NULL,
  kind       TEXT NOT NULL,
  status     TEXT NOT NULL CHECK (status IN ('running', 'waiting', 'done', 'failed')),
  state_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS event (
  id            TEXT PRIMARY KEY,
  run_id        TEXT NOT NULL REFERENCES run (id) ON DELETE CASCADE,
  parent_id     TEXT,
  type          TEXT NOT NULL,
  name          TEXT NOT NULL,
  input_json    TEXT,
  output_json   TEXT,
  error         TEXT,
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd      REAL NOT NULL DEFAULT 0,
  started_at    TEXT NOT NULL,
  ended_at      TEXT
);
CREATE INDEX IF NOT EXISTS event_by_run ON event (run_id, started_at);
