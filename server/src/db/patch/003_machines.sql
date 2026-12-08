-- Standalone machines (not guests of a hypervisor), reached directly. Windows over WinRM today; os_family/connection leave room for Linux over SSH
-- and for other modules that need to reach a machine.
CREATE TABLE IF NOT EXISTS machines (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT    NOT NULL,
  host         TEXT    NOT NULL,                       -- host name or IP
  os_family    TEXT    NOT NULL DEFAULT 'windows' CHECK (os_family IN ('windows','linux')),
  kind         TEXT    NOT NULL DEFAULT 'server'  CHECK (kind IN ('server','workstation')),
  connection   TEXT    NOT NULL DEFAULT 'winrm'   CHECK (connection IN ('winrm','ssh')),
  port         INTEGER NOT NULL DEFAULT 5985,
  use_https    INTEGER NOT NULL DEFAULT 0,
  username     TEXT,
  password     TEXT,
  force_close  INTEGER NOT NULL DEFAULT 1,             -- Windows restart with /f; the default follows `kind` when the machine is added
  notes        TEXT,
  created_at   TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at   TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_machines_name ON machines(name COLLATE NOCASE);

-- HTTPS (5986) for the WinRM credentials of a hypervisor guest, too.
ALTER TABLE guest_winrm_credentials ADD COLUMN use_https INTEGER NOT NULL DEFAULT 0;

-- patch_runs: a run belongs either to a hypervisor connection or to a machine. SQLite cannot drop NOT NULL in place, so the table is rebuilt (rows are copied by name).
CREATE TABLE patch_runs_new (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  connection_id       INTEGER,
  machine_id          INTEGER,
  node                TEXT NOT NULL,
  guest_type          TEXT NOT NULL,   -- qemu | lxc | vm | machine
  vmid                TEXT NOT NULL,   -- for a machine: its id
  vm_name             TEXT,
  os_family           TEXT,
  status              TEXT NOT NULL DEFAULT 'dry_run',
  packages_affected   TEXT,
  dry_run_output      TEXT,
  apply_output        TEXT,
  error               TEXT,
  triggered_by        TEXT,
  approved_by         TEXT,
  created_at          TEXT DEFAULT (datetime('now')),
  started_at          TEXT,
  completed_at        TEXT,
  guest_host          TEXT,
  reboot_required     INTEGER,
  reboot_packages     TEXT,
  blockers            TEXT,
  paused_units        TEXT,
  failure_reason      TEXT,
  selected_packages   TEXT,
  held_back           TEXT,
  restart_state       TEXT,
  restart_at          TEXT,
  restart_by          TEXT,
  restart_force       INTEGER,
  restart_boot_before TEXT,
  restart_started_at  TEXT,
  restart_finished_at TEXT,
  restart_downtime_s  INTEGER,
  restart_note        TEXT,
  FOREIGN KEY (connection_id) REFERENCES hypervisor_connections(id) ON DELETE CASCADE,
  FOREIGN KEY (machine_id)    REFERENCES machines(id) ON DELETE CASCADE,
  CHECK ((connection_id IS NOT NULL AND machine_id IS NULL) OR (connection_id IS NULL AND machine_id IS NOT NULL))
);
INSERT INTO patch_runs_new (id, connection_id, node, guest_type, vmid, vm_name, os_family, status, packages_affected, dry_run_output, apply_output, error, triggered_by, approved_by,
    created_at, started_at, completed_at, guest_host, reboot_required, reboot_packages, blockers, paused_units, failure_reason, selected_packages, held_back,
    restart_state, restart_at, restart_by, restart_force, restart_boot_before, restart_started_at, restart_finished_at, restart_downtime_s, restart_note)
  SELECT id, connection_id, node, guest_type, vmid, vm_name, os_family, status, packages_affected, dry_run_output, apply_output, error, triggered_by, approved_by,
    created_at, started_at, completed_at, guest_host, reboot_required, reboot_packages, blockers, paused_units, failure_reason, selected_packages, held_back,
    restart_state, restart_at, restart_by, restart_force, restart_boot_before, restart_started_at, restart_finished_at, restart_downtime_s, restart_note
  FROM patch_runs;
DROP TABLE patch_runs;
ALTER TABLE patch_runs_new RENAME TO patch_runs;
CREATE INDEX idx_patch_runs_connection ON patch_runs(connection_id);
CREATE INDEX idx_patch_runs_machine    ON patch_runs(machine_id);
CREATE INDEX idx_patch_runs_status     ON patch_runs(status);
CREATE INDEX idx_patch_runs_created    ON patch_runs(created_at);
CREATE INDEX idx_patch_runs_restart    ON patch_runs(restart_state);
