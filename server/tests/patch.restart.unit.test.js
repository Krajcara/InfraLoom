'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseBoot, restartCommand, restartAccepted, parseWhen, BOOT_COMMANDS } = require('../src/lib/patchRestart');

test('boot marker: found in the output, nothing else is accepted', () => {
  assert.equal(parseBoot('noise\nBOOT:479a8f22-5e91-4f37-a5bc-b1ab2b0be1b4-3\n'), '479a8f22-5e91-4f37-a5bc-b1ab2b0be1b4-3');
  assert.equal(parseBoot('BOOT:2026-12-08T09:00:00.0000000Z'), '2026-12-08T09:00:00.0000000Z');
  assert.equal(parseBoot('BOOT:'), null);
  assert.equal(parseBoot(''), null);
  assert.equal(parseBoot(undefined), null);
});

test('Linux restart is detached; Windows restart uses shutdown.exe, and /f only when asked', () => {
  for (const f of ['debian', 'rhel', 'alpine']) {
    const c = restartCommand(f);
    assert.match(c, /^setsid nohup sh -c /);
    assert.match(c, /& echo RESTART_SCHEDULED$/);
  }
  assert.doesNotMatch(restartCommand('windows'), / \/f /);
  assert.doesNotMatch(restartCommand('windows', { force: false }), / \/f /);
  assert.match(restartCommand('windows', { force: true }), /shutdown\.exe \/r \/t 15 .* \/f /);
  assert.throws(() => restartCommand('freebsd'));
});

test('restart answer', () => {
  assert.ok(restartAccepted('RESTART_SCHEDULED'));
  assert.ok(!restartAccepted('RESTART_FAILED 1190'));
  assert.ok(!restartAccepted(''));
});

test('restart time: past, garbage and too far away are refused; "now" slack is allowed', () => {
  const now = Date.parse('2026-12-08T10:00:00Z');
  assert.equal(parseWhen('2026-12-08T23:00:00+01:00', now).iso, '2026-12-08T22:00:00.000Z');
  assert.equal(parseWhen('2026-12-08T09:59:30Z', now).iso, '2026-12-08T10:00:00.000Z');
  for (const bad of ['2026-12-08T09:00:00Z', 'tomorrow', '', null, 5, '2027-02-01T00:00:00Z', '2026-13-45T00:00:00Z']) assert.ok(parseWhen(bad, now).error, String(bad));
});

test('boot commands exist for every supported family', () => {
  for (const f of ['debian', 'rhel', 'alpine', 'windows']) assert.ok(BOOT_COMMANDS[f]);
});
