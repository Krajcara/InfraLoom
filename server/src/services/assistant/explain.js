'use strict';

// Alert explanations: after an alert has ALREADY gone out the normal way, the assistant looks at the current state and
// the runbook and sends a short second message: what failed, what is related, and what the runbook says to do.
// The alert itself never waits for this. Alerts that arrive close together (a power cut, a node going down) are
// collected for a short while and explained in one message, and explanations are rate-limited.

const EXPLAINABLE = new Set([
  'monitor_down',
  'hypervisor_down',
  'hypervisor_threshold_critical',
  'device_health_critical',
  'ups_offline',
  'patch_failed',
]);

const COLLECT_MS = Number(process.env.ASSISTANT_EXPLAIN_COLLECT_MS) || 60 * 1000; // wait for related alerts
const MIN_GAP_MS = Number(process.env.ASSISTANT_EXPLAIN_MIN_GAP_MS) || 2 * 60 * 1000; // at most one explanation this often
const MAX_PER_HOUR = 10;
const MAX_ALERTS_IN_ONE = 10;

let pending = [];
let timer = null;
let lastRun = 0;
const recent = []; // timestamps of sent explanations

function enabled() {
  try {
    return require('./index').getSettings().enabled && require('./index').getSettings().explain_enabled;
  } catch {
    return false;
  }
}

/** Called by notify() after an alert was sent. Never throws, never waits. */
function onAlert(message, eventType) {
  try {
    if (!EXPLAINABLE.has(eventType) || !enabled()) return;
    pending.push({ message: String(message).slice(0, 500), eventType, at: new Date() });
    if (!timer) {
      const wait = Math.max(COLLECT_MS, lastRun + MIN_GAP_MS - Date.now());
      timer = setTimeout(flush, wait);
      if (timer.unref) timer.unref();
    }
  } catch (err) {
    console.error('[assistant] could not queue an alert explanation:', err.message);
  }
}

async function flush() {
  timer = null;
  const batch = pending;
  pending = [];
  if (!batch.length) return;
  const hourAgo = Date.now() - 3600000;
  while (recent.length && recent[0] < hourAgo) recent.shift();
  if (recent.length >= MAX_PER_HOUR) {
    console.log(`[assistant] skipped explaining ${batch.length} alert(s): hourly limit reached`);
    return;
  }
  lastRun = Date.now();
  recent.push(lastRun);
  try {
    const text = await explain(batch);
    const { notify } = require('../notificationService');
    const name = require('./index').getSettings().name;
    await notify(`${name} — about the alert${batch.length > 1 ? 's' : ''} above:\n\n${text}`, 'assistant_alert_explanation');
  } catch (err) {
    console.error('[assistant] alert explanation failed:', err.message);
  }
}

/** Writes the explanation text for a batch of alerts (exported for tests and the "explain now" button). */
async function explain(batch) {
  const a = require('./index');
  const s = a.getSettings();
  // Explanations go to the administrators' channels, so they may use the wiki like an administrator.
  const system = { username: 'alerts', role: 'admin' };
  const tools = a.toolsFor(system);
  const names = tools.map((t) => t.function.name);
  const src = { wiki: names.includes('find_runbook'), files: names.includes('search_files') };
  const withKb = src.wiki;
  const alerts = batch.slice(0, MAX_ALERTS_IN_ONE).map((b) => `- ${b.at.toLocaleTimeString('en-GB')} ${b.message}`).join('\n');
  const more = batch.length > MAX_ALERTS_IN_ONE ? `\n(and ${batch.length - MAX_ALERTS_IN_ONE} more alerts)` : '';
  const messages = [
    {
      role: 'system',
      content:
        a.systemPrompt(s, system, src) +
        '\n\nYou are writing a short follow-up message to alerts that were just sent to the administrator by chat or e-mail. ' +
        'Plain text only, no Markdown, at most 8 short lines. Say what failed and what is related right now (use the tools), ' +
        'the likely cause if the data shows it, and the first steps to check or fix it' +
        (withKb ? ' from the runbook (name the page and give its link).' : '.') +
        ' Call recent_changes to see whether something changed just before (a restart, an update, a stopped guest) and mention it if so.' +
        ' If several alerts share one cause (one node, power, network), say so. Do not repeat the alerts word for word.',
    },
    { role: 'user', content: `Alerts:\n${alerts}${more}` },
  ];
  const r = await a.exclusive(() => a.runAgent({ s, messages, tools }));
  if (!r.reply) throw new Error('the model returned an empty explanation');
  return r.reply;
}

function _reset() {
  pending = [];
  if (timer) clearTimeout(timer);
  timer = null;
  lastRun = 0;
  recent.length = 0;
}

module.exports = { onAlert, explain, EXPLAINABLE, _reset };
