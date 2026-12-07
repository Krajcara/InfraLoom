'use strict';

// /api/assistant/files — the assistant's knowledge files and folders. Administrators only (the files may describe the
// whole setup); the assistant itself reads them through its read-only tools.

const express = require('express');
const { requireAuth, requireRole } = require('../middleware/auth');
const { writeAuditLog } = require('../middleware/audit');
const files = require('../services/assistant/files');

const router = express.Router();
router.use(requireAuth, requireRole('superadmin', 'admin'));

function audit(req, action, details) {
  writeAuditLog({ user_id: req.user.id, username: req.user.username, action, module: 'assistant', entity_type: 'assistant_file', details, ip_address: req.ip });
}

function handle(fn) {
  return (req, res) => {
    try {
      fn(req, res);
    } catch (err) {
      if (err instanceof files.FileError) return res.status(err.status).json({ error: err.message });
      console.error('[assistant files]', err);
      res.status(500).json({ error: 'Something went wrong' });
    }
  };
}

const id = (req) => parseInt(req.params.id, 10);

router.get('/', handle((req, res) => res.json(files.listAll())));

router.post('/folders', handle((req, res) => {
  const f = files.createFolder(req.body || {});
  audit(req, 'assistant.folder_create', { name: f.name });
  res.status(201).json(f);
}));

router.put('/folders/:id', handle((req, res) => {
  const f = files.updateFolder(id(req), req.body || {});
  audit(req, 'assistant.folder_update', { name: f.name });
  res.json(f);
}));

router.delete('/folders/:id', handle((req, res) => {
  const f = files.deleteFolder(id(req));
  audit(req, 'assistant.folder_delete', { name: f.name });
  res.json({ ok: true });
}));

// Upload: the file as the request body, its name in X-Filename; ?folder_id= and ?overwrite=1 optional.
router.post('/upload', express.raw({ type: () => true, limit: '1mb' }), handle((req, res) => {
  let name = '';
  try { name = decodeURIComponent(req.get('X-Filename') || ''); } catch { name = req.get('X-Filename') || ''; }
  const f = files.createFile({ folder_id: req.query.folder_id, name, content: req.body }, req.user, { overwrite: req.query.overwrite === '1' });
  audit(req, f.replaced ? 'assistant.file_replace' : 'assistant.file_upload', { name: f.path });
  res.status(f.replaced ? 200 : 201).json({ id: f.id, path: f.path, replaced: !!f.replaced });
}));

router.post('/', handle((req, res) => {
  const f = files.createFile(req.body || {}, req.user);
  audit(req, 'assistant.file_create', { name: f.path });
  res.status(201).json(f);
}));

router.get('/:id', handle((req, res) => res.json(files.getFile(id(req)))));

router.get('/:id/download', handle((req, res) => {
  const f = files.getFile(id(req));
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.send(f.content);
}));

router.put('/:id', handle((req, res) => {
  const f = files.updateFile(id(req), req.body || {}, req.user);
  audit(req, 'assistant.file_update', { name: f.path });
  res.json(f);
}));

router.delete('/:id', handle((req, res) => {
  const f = files.deleteFile(id(req));
  audit(req, 'assistant.file_delete', { name: f.path });
  res.json({ ok: true });
}));

module.exports = router;
