-- Scheduled patching policies, their runs and what happened to each machine in a run.
CREATE TABLE IF NOT EXISTS patch_policies (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  name           TEXT    NOT NULL,
  enabled        INTEGER NOT NULL DEFAULT 1,
  schedule_type  TEXT    NOT NULL CHECK (schedule_type IN ('once','daily','weekly','monthly','cron')),
  run_at         TEXT,                      -- once: ISO 8601 instant
  schedule_time  TEXT,                      -- HH:MM, server local time
  schedule_days  TEXT,                      -- weekly: JSON array of 0-6 (0 = Sunday)
  schedule_dom   INTEGER,                   -- monthly: 1-31
  cron           TEXT,                      -- cron: five fields
  action         TEXT    NOT NULL DEFAULT 'check' CHECK (action IN ('check','security','all')),
  restart        TEXT    NOT NULL DEFAULT 'none'  CHECK (restart IN ('none','if_needed')),
  window_minutes INTEGER NOT NULL DEFAULT 120,
  parallel       INTEGER NOT NULL DEFAULT 2,
  scope          TEXT    NOT NULL DEFAULT 'all'   CHECK (scope IN ('all','selected')),
  include_targets TEXT,                     -- scope = selected: JSON array of target keys
  exclude_targets TEXT,                     -- scope = all: JSON array of target keys
  next_run_at    TEXT,                      -- ISO 8601, UTC; NULL = nothing planned
  last_run_at    TEXT,
  created_by     TEXT,
  created_at     TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at     TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_patch_policies_name ON patch_policies(name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_patch_policies_next ON patch_policies(enabled, next_run_at);

CREATE TABLE IF NOT EXISTS patch_policy_runs (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  policy_id      INTEGER REFERENCES patch_policies(id) ON DELETE SET NULL,
  policy_name    TEXT    NOT NULL,
  trigger        TEXT    NOT NULL DEFAULT 'schedule',   -- schedule | manual
  status         TEXT    NOT NULL DEFAULT 'running',    -- running | done | partial | failed | missed | skipped
  started_by     TEXT,
  started_at     TEXT    NOT NULL DEFAULT (datetime('now')),
  finished_at    TEXT,
  window_ends_at TEXT,
  summary        TEXT,                                  -- JSON { outcome: count }
  note           TEXT
);
CREATE INDEX IF NOT EXISTS idx_patch_policy_runs_policy ON patch_policy_runs(policy_id, started_at);

CREATE TABLE IF NOT EXISTS patch_policy_items (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  policy_run_id  INTEGER NOT NULL REFERENCES patch_policy_runs(id) ON DELETE CASCADE,
  target_key     TEXT    NOT NULL,
  target_label   TEXT    NOT NULL,
  patch_run_id   INTEGER REFERENCES patch_runs(id) ON DELETE SET NULL,
  outcome        TEXT    NOT NULL,   -- up_to_date | checked | patched | patched_restarted | failed | skipped
  note           TEXT,
  started_at     TEXT,
  finished_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_patch_policy_items_run ON patch_policy_items(policy_run_id);
