'use strict';

// The assistant's picture, shown on the chat button and in the chat. Kept in the (encrypted) database of this
// installation — not in the code — so each installation can use its own picture. Only PNG, JPEG and WebP are
// accepted, recognised by their first bytes (never SVG, which can carry script).

const crypto = require('crypto');
const db = require('../../db/database');

const MAX_BYTES = 512 * 1024;
const KEY = 'assistant_avatar';

function sniff(buf) {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}

function save(body) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.alloc(0);
  if (!buf.length) throw new Error('No picture was sent.');
  if (buf.length > MAX_BYTES) throw new Error('The picture is too large (at most 512 KB).');
  const type = sniff(buf);
  if (!type) throw new Error('Only PNG, JPEG or WebP pictures are accepted.');
  const version = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12);
  const value = JSON.stringify({ type, version, data: buf.toString('base64') });
  db.prepare(
    "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
  ).run(KEY, value);
  return { type, version, bytes: buf.length };
}

function read() {
  const raw = db.prepare('SELECT value FROM settings WHERE key = ?').get(KEY)?.value;
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

function get() {
  const a = read();
  return a ? { type: a.type, data: Buffer.from(a.data, 'base64') } : null;
}

function info() {
  const a = read();
  return a ? { type: a.type, version: a.version } : null;
}

function remove() {
  db.prepare('DELETE FROM settings WHERE key = ?').run(KEY);
}

module.exports = { save, get, info, remove, MAX_BYTES };
