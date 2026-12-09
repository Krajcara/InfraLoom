# InfraLoom 1.29.0 — Pause a licence

## New
- **Pause / Resume** next to each licence (administrators and operators). Pause until a date, or until you resume it, with an optional reason.
- While paused the licence stays in the list (dimmed, *Paused until … — reason*) but raises no expiry warnings: no notification, not on the status/TV dashboard, not on the Dashboard widget, not in the AI assistant.
- The pause **ends by itself** after its last day. The licence is then flagged *Pause ended — renew when paid* and the normal warnings return. **Renew** also ends a pause.
- Pause and resume are written to the audit log.
- *Hide* is unchanged: it only removes the licence from the list and has no end date.

## Technical
- New columns on `licences` (added automatically on start): `paused`, `paused_until`, `pause_reason`. No migration step, existing data untouched.
- `POST /api/licences/:id/pause` `{until?, reason?}` and `POST /api/licences/:id/resume`; `expiry_status` is `paused` while paused.
- 7 new tests in `licences.pause.test.js` (the whole suite passes).

## Not verified
- Date handling uses UTC dates: around midnight the pause may end up to a few hours earlier or later than your local date.
- The daily notification itself was not run end to end; the same query filter is covered by the status page test.
