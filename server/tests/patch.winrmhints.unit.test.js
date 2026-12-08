'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { winrmHint, parseProbe, SETUP_HTTP, SETUP_HTTPS, PROBE_SCRIPT } = require('../src/lib/winrmHints');

test('each common WinRM failure gets a specific hint', () => {
  assert.match(winrmHint('WinRM HTTP 401: x'), /Basic/);
  assert.match(winrmHint('WinRM HTTP 403: x', { https: false }), /HTTPS/);
  assert.doesNotMatch(winrmHint('WinRM HTTP 403: x', { https: true }), /AllowUnencrypted/);
  assert.match(winrmHint('connect ECONNREFUSED 10.0.0.9:5985', { port: 5985 }), /5985/);
  assert.match(winrmHint('timeout of 35000ms exceeded'), /firewall/);
  assert.match(winrmHint('getaddrinfo ENOTFOUND pc1'), /does not resolve/);
  assert.match(winrmHint('write EPROTO ... wrong version number', { https: true }), /does not speak HTTPS/);
  assert.match(winrmHint('write EPROTO ... wrong version number', { https: false }), /Use HTTPS/);
  assert.match(winrmHint('socket hang up', { https: false }), /Use HTTPS/);
  assert.equal(winrmHint('something else'), null);
  assert.equal(winrmHint(undefined), null);
});

test('the probe answer is parsed, anything else is not', () => {
  assert.deepEqual(parseProbe('x\nINFRALOOM_PROBE|WS01|Windows 11 Pro|10.0.22631|True|Running\n'), { computer: 'WS01', os: 'Windows 11 Pro', version: '10.0.22631', admin: true, updateService: 'Running' });
  assert.equal(parseProbe('INFRALOOM_PROBE|WS01|Windows|1|False|missing').admin, false);
  assert.equal(parseProbe('nothing'), null);
  assert.equal(parseProbe(''), null);
});

test('the setup scripts cover what the hints promise', () => {
  assert.match(SETUP_HTTP, /Auth\\Basic/);
  assert.match(SETUP_HTTP, /AllowUnencrypted/);
  assert.match(SETUP_HTTPS, /New-SelfSignedCertificate/);
  assert.match(SETUP_HTTPS, /Listener -Transport HTTPS/);
  assert.match(SETUP_HTTPS, /5986/);
  assert.doesNotMatch(SETUP_HTTPS, /AllowUnencrypted/);
  assert.match(PROBE_SCRIPT, /INFRALOOM_PROBE/);
});
