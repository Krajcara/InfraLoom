'use strict';

const db = require('../db/database');
const { notify } = require('./notificationService');

const { expiryState, NOT_PAUSED_SQL } = require('../lib/licenceExpiry');

// Entra ID app secrets have no renewal-period concept — one fixed window.
const WARNING_WINDOW_DAYS = 30;

function daysUntil(dateStr) {
  return Math.ceil((new Date(dateStr) - new Date()) / 86400000);
}

/** Checks licences and Entra ID app secrets for items expiring soon or
 * already expired, and sends a digest notification for each (tagged with
 * separate event types so they can be enabled/disabled independently).
 * Never throws — logs and swallows errors so a bad run doesn't crash the
 * scheduler. */
async function checkExpiries() {
  try {
    const licences = db
      .prepare(`SELECT vendor, licence_type, expiry_date, billing_period FROM licences WHERE hidden = 0 AND ${NOT_PAUSED_SQL} AND expiry_date IS NOT NULL`)
      .all()
      .map((l) => ({ ...l, days: expiryState(l.expiry_date, l.billing_period).days, status: expiryState(l.expiry_date, l.billing_period).status }))
      .filter((l) => l.status === 'expiring' || l.status === 'expired'); // per-licence window: monthly 5d, yearly 35d

    const entraApps = db
      .prepare("SELECT app_name, secret_expiry FROM entra_apps WHERE hidden = 0 AND secret_expiry IS NOT NULL")
      .all()
      .map((a) => ({ ...a, days: daysUntil(a.secret_expiry) }))
      .filter((a) => a.days <= WARNING_WINDOW_DAYS);

    if (licences.length > 0) {
      const lines = licences.map((l) => {
        const status = l.days < 0 ? `expired ${-l.days}d ago` : `expires in ${l.days}d`;
        return `  - ${l.vendor} ${l.licence_type}${l.billing_period ? ` (${l.billing_period})` : ''}: ${status}`;
      });
      await notify(`InfraLoom — licences expiring soon:\n${lines.join('\n')}`, 'licence_expiring');
    }

    if (entraApps.length > 0) {
      const lines = entraApps.map((a) => {
        const status = a.days < 0 ? `expired ${-a.days}d ago` : `expires in ${a.days}d`;
        return `  - ${a.app_name}: ${status}`;
      });
      await notify(`InfraLoom — Entra ID app secrets expiring soon:\n${lines.join('\n')}`, 'entra_expiring');
    }
  } catch (err) {
    console.error('[expiryChecker] check failed:', err.message);
  }
}

module.exports = { checkExpiries };
