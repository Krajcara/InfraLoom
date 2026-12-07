'use strict';

// Notes: short facts an administrator asked the assistant to remember ("the MariaDB for Technitium is LXC 203").
// They are given to the model with every question. Only administrators can add them (by saying "remember ..." in the
// chat, or in Settings → Assistant), every note can be seen and deleted there, and anything that looks like a
// password or key is refused — the notes are read by the model for every user.

const db = require('../../db/database');
const { writeAuditLog } = require('../../middleware/audit');

const MAX_NOTES = 50;
const MAX_CHARS = 300;
const PROMPT_BUDGET = 3000;

// Explicit requests only: the remember tool is offered when the user's own message asks for it.
const REMEMBER_RE = /\b(remember|memorize|make a note|note that|keep in mind|don'?t forget|zapamti|upamti|zabele[žz]i)\b/i;
const SECRET_RE = /\b(password|passwd|pwd|lozinka|šifra|sifra|secret|token|api[ _-]?key|private key|community string)\b|-----BEGIN|\b[A-Za-z0-9+/=_-]{32,}\b/i;

const isAdmin = (user) => ['superadmin', 'admin'].includes(user?.role);

function list() {
  return db.prepare('SELECT id, text, created_by, created_at FROM assistant_notes ORDER BY id').all();
}

function add(text, user) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!t) throw new Error('The note is empty.');
  if (t.length > MAX_CHARS) throw new Error(`A note can have at most ${MAX_CHARS} characters.`);
  if (SECRET_RE.test(t)) throw new Error('Notes must not contain passwords, tokens or keys (every user\'s questions see the notes). Keep secrets in InfraLoom or a password manager.');
  if (db.prepare('SELECT COUNT(*) AS n FROM assistant_notes').get().n >= MAX_NOTES) throw new Error(`There are already ${MAX_NOTES} notes; delete some in Settings → Assistant first.`);
  if (db.prepare('SELECT 1 FROM assistant_notes WHERE lower(text) = lower(?)').get(t)) return { duplicate: true, text: t };
  const id = db.prepare('INSERT INTO assistant_notes (text, created_by) VALUES (?, ?)').run(t, user.username).lastInsertRowid;
  writeAuditLog({ user_id: user.id, username: user.username, action: 'assistant.note_add', module: 'assistant', entity_type: 'assistant_note', entity_id: String(id), details: { text: t } });
  return { id, text: t };
}

function remove(id, user) {
  const n = db.prepare('DELETE FROM assistant_notes WHERE id = ?').run(id).changes;
  if (n) writeAuditLog({ user_id: user.id, username: user.username, action: 'assistant.note_delete', module: 'assistant', entity_type: 'assistant_note', entity_id: String(id) });
  return n > 0;
}

/** The notes as a block for the system prompt (newest last, within a size budget). */
function promptBlock() {
  const notes = list();
  if (!notes.length) return '';
  const lines = [];
  let size = 0;
  for (const n of notes.slice().reverse()) {
    const line = `- ${n.text}`;
    if (size + line.length > PROMPT_BUDGET) break;
    lines.unshift(line);
    size += line.length;
  }
  return `\n\nNotes the administrator asked you to remember (facts about this setup; they may be outdated, live tool data wins):\n${lines.join('\n')}`;
}

const DEFINITION = {
  type: 'function',
  function: {
    name: 'remember_note',
    description:
      'Saves a short fact the user explicitly asked you to remember, so you know it in later conversations. ' +
      'Write it as one clear standalone sentence. Never save passwords, tokens or keys.',
    parameters: { type: 'object', properties: { text: { type: 'string', description: 'The fact, e.g. "The MariaDB for Technitium runs in LXC 203 on atlas."' } }, required: ['text'] },
  },
};

/** The remember tool for this request, or null: administrators only, and only when their message asks to remember. */
function toolFor(user, lastMessage) {
  if (!isAdmin(user) || !REMEMBER_RE.test(String(lastMessage || ''))) return null;
  return {
    definition: DEFINITION,
    handler: (args) => {
      try {
        const r = add(args?.text, user);
        return r.duplicate ? { saved: false, note: 'This is already remembered.' } : { saved: true, text: r.text };
      } catch (err) {
        return { saved: false, error: err.message };
      }
    },
  };
}

module.exports = { list, add, remove, promptBlock, toolFor, MAX_NOTES, MAX_CHARS };
