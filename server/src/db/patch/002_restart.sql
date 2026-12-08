-- Scheduled restart of a machine after patching, and the check that it came back.
-- restart_state: NULL (nothing planned) | scheduled | running | waiting | done | failed | cancelled | missed
ALTER TABLE patch_runs ADD COLUMN restart_state TEXT;
ALTER TABLE patch_runs ADD COLUMN restart_at TEXT;            -- ISO 8601, UTC
ALTER TABLE patch_runs ADD COLUMN restart_by TEXT;
ALTER TABLE patch_runs ADD COLUMN restart_force INTEGER;      -- Windows only: 1 = shutdown /f (close applications)
ALTER TABLE patch_runs ADD COLUMN restart_boot_before TEXT;   -- boot id (Linux) / last boot time (Windows) before the restart
ALTER TABLE patch_runs ADD COLUMN restart_started_at TEXT;
ALTER TABLE patch_runs ADD COLUMN restart_finished_at TEXT;
ALTER TABLE patch_runs ADD COLUMN restart_downtime_s INTEGER;
ALTER TABLE patch_runs ADD COLUMN restart_note TEXT;          -- what happened, in words
CREATE INDEX IF NOT EXISTS idx_patch_runs_restart ON patch_runs(restart_state);

-- Per Windows machine: close applications that block the restart (shutdown /f)? Default is ON (servers).
CREATE TABLE IF NOT EXISTS patch_guest_settings (
  connection_id INTEGER NOT NULL,
  vmid          TEXT    NOT NULL,
  force_close   INTEGER NOT NULL DEFAULT 1,
  updated_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (connection_id, vmid)
);
