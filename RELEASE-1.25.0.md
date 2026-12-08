# InfraLoom 1.25.0 — Patch Management, phase 1

You choose what gets installed, and Windows updates now install properly.

## New
- **Choose what to install.** The approval panel lists every pending package/update with a checkbox, filter, *Select all shown* / *Select none*
  and a counter (*Approve & apply 2 of 4*). All ticked = full upgrade. Debian/Ubuntu, RHEL/Fedora, Alpine and Windows.
- **Security / New flags.** Debian/Ubuntu packages are flagged *Security* (from the repository) and *New* (not installed yet, e.g. a new kernel).
- **`apt --with-new-pkgs`.** New kernels and new dependencies are installed instead of being kept back; what apt still holds back is shown under *Kept back by apt*.
- **Windows: per-update selection** with KB number, size, Security and Restart flags.
- **Windows: install as a scheduled task under SYSTEM.** Windows refuses Download/Install from a remote session (`0x80070005`), so the install
  now runs on the machine itself, logs to `C:\ProgramData\InfraLoom\` (SYSTEM + Administrators only) and InfraLoom follows the log live.
  Result is success / partial / failed.
- **Better diagnosis:** disk full (`0x80070070`), access denied, Windows Update error codes (`0x80240022`, `0x8024200D`, `0x80073712`, `0x800F0922`, `0x80070BC9`),
  Windows network errors, partially installed updates, lost agent and timeout.

## Technical
- DB migration `server/src/db/patch/001_selection.sql` (adds `selected_packages`, `held_back` to `patch_runs`); runs automatically at start.
- Selected names/ids are validated on the server (strict patterns) before reaching a shell or PowerShell; an empty, unknown or malformed selection is HTTP 400.
- Checks made before the upgrade have no Windows update ids and can only be applied whole; run the check again to choose.
- 37 new tests (340 server tests in total, all passing).

## Not verified
- The Windows SYSTEM-task install was tested only against a simulated machine, **not on a real Windows Server**. Please test one update on a real server first.
