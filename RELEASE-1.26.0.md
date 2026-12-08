# InfraLoom 1.26.0 — Patch Management, phase 2: restart

## New
- **Restart after patching:** *Restart now*, *Tonight at midnight*, or *Schedule* at a chosen date/time (administrators). One restart per machine at a time; cancel while it is waiting.
- **Verified restart:** a boot marker is read before and after (Linux: boot id + PID 1 start, so LXC containers work; Windows: last boot time). The restart is *done* only when the marker changed;
  the downtime is recorded. A machine that never goes down (5 min) or does not come back (20 min) is marked *failed* with a notification.
- **Maintenance window:** the machine's monitors are muted during the restart and a few minutes after.
- **Missed / interrupted:** more than an hour late (InfraLoom was off) = *missed*, never run late. An InfraLoom restart while waiting for a machine resumes the wait.
- **Windows `/f` per machine** (default on, *Remember for this machine*); also available per restart.
- New notification event *Scheduled restart failed or was missed*; badge in the machine list (*Restart <time>* / *Restarting...*).

## Technical
- Migration `server/src/db/patch/002_restart.sql` (restart_* columns on `patch_runs`, table `patch_guest_settings`).
- New: `lib/patchRestart.js`, `services/patchRestartService.js` (30 s scheduler), routes `POST /runs/:id/restart`, `POST /runs/:id/restart/cancel`, `GET/PUT /guest-settings/:connectionId/:vmid`.
- `when: "at"` without a time is rejected (it must never mean "now").
- 14 new tests (354 in total, all passing).

## Not verified
- Not tried on a real machine. The restart flow was tested against a simulated machine that goes down and comes back with a new boot id, and the UI in a browser against a fake Proxmox.
  Please test on one non-critical Linux guest and one Windows VM (try with /f off first). Note: the Windows install (1.25.0) is also still untested on real Windows.
