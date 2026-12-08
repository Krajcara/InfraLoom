# InfraLoom 1.28.0 — Patch Management, phase 4: scheduled patching

## New
- **Policies** (new tab in Patch Management): when (once / daily / weekly / monthly / cron), what (check only / security only / all updates), restart if needed, window (15–720 min),
  machines at a time (1–5), and which machines (all except some, or only some — hypervisor guests and standalone computers).
- **A policy saved by an administrator is the approval** for what it installs.
- **Security only** for Debian/Ubuntu and Windows; other systems are skipped and reported, not patched with everything.
- **Window, misfire, no double runs:** a machine whose turn comes after the window is skipped; a run more than 10 minutes late is recorded as *missed*; a busy machine or a still-running policy is skipped; a one-time policy switches itself off.
- **Results** tab: every run, machine by machine, with the reason for failures and skips; results survive deleting the policy. *Machines* shows what a policy covers right now; *Run now* starts it immediately.
- New notification event *Patch policy finished*.

## Technical
- Migration `server/src/db/patch/004_policies.sql` (`patch_policies`, `patch_policy_runs`, `patch_policy_items`).
- New: `lib/patchSchedule.js` (own cron parser and next-run calculation, server local time), `services/patchPolicyService.js` (30 s scheduler), `routes/patchPolicies.js` (`/api/patch-management/policies`).
- 25 new tests (390 in total, all passing).

## Not verified
- Nothing ran against real machines or real hypervisors: the policy logic was tested with simulated machines and one fake WinRM computer. A scheduled run was never waited for in real time; the scheduler is tested by calling it with a chosen time.
- Daylight-saving changes were not considered: a policy at 02:30 on the night the clocks change may run an hour off or not at all.
- The Windows install (1.25.0), restart (1.26.0) and standalone computers over HTTPS (1.27.0) are still untested on real machines. **Start with a "Check only" policy.**
