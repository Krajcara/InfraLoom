# InfraLoom 1.27.0 — Patch Management, phase 3: standalone Windows computers

## New
- **Standalone computers** (Patch Management): add Windows servers and workstations that are not hypervisor guests — name, host/IP, type, administrator account, port, **Use HTTPS**.
  They are checked, patched (choose updates, SYSTEM task) and restarted like any guest.
- **Type decides the `/f` default:** server = on, workstation = off; per computer, changeable in the form and in the restart panel.
- **Test connection:** computer name, Windows version, administrator or not, Windows Update service, and a plain-language hint for each common failure.
- **HTTPS (5986) for WinRM**, also for the credentials of Windows VMs on Proxmox and Hyper-V. *How to prepare the computer* shows the PowerShell for HTTP and HTTPS.
- Passwords are never returned to the browser; an empty password field keeps the saved one.

## Technical
- Migration `server/src/db/patch/003_machines.sql`: table `machines` (os_family windows/linux, connection winrm/ssh, kind server/workstation), `use_https` on `guest_winrm_credentials`,
  and a **rebuild of `patch_runs`** (`connection_id` is nullable, new `machine_id`; a run belongs to a connection or a machine, never both). Existing runs are copied by column name; indexes are recreated.
  Back up before upgrading as always (the app's Backup does it).
- New routes under `/api/patch-management/machines` (list, add, change, delete, test, dry-run, setup-help); `GET /overview` also returns `machines`.
- 11 new tests (365 in total, all passing), including a fake WinRM endpoint (`tests/_fakeWinrm.js`).

## Not verified
- No real Windows computer was reached: everything ran against a simulated WinRM endpoint over plain HTTP. **HTTPS (5986) was not exercised at all**, and neither were the PowerShell setup scripts.
  Test one computer first (Test connection), then a check, then one update.
- Windows install (1.25.0) and restart (1.26.0) are still untested on real machines.
