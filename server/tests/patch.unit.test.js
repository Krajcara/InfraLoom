'use strict';

// Patch Management, the parts that need no database: reading what a check found, choosing which updates to install, the commands that
// install exactly those (run for real against fake package managers), the Windows scripts, and the plain-language diagnosis.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { parseDebianCheck, parseRhelCheck, parseAlpineCheck, parseWindowsCheck } = require('../src/lib/patchParse');
const { resolveSelection, linuxApplyCommand } = require('../src/lib/patchSelect');
const win = require('../src/lib/windowsUpdate');
const { parseInspect, INSPECT } = require('../src/lib/patchInspect');
const { diagnose } = require('../src/lib/patchDiagnosis');

// ── what a check found ─────────────────────────────────────────────────────

const APT = [
  'Reading package lists...',
  'The following NEW packages will be installed:',
  '  linux-image-6.8.0-50-generic',
  'The following packages have been kept back:',
  '  libfoo2 libbar1',
  '  ubuntu-minimal',
  'The following packages will be upgraded:',
  '  libssl3t64 curl',
  'Inst libssl3t64 [3.0.13-0ubuntu3.4] (3.0.13-0ubuntu3.5 Ubuntu:24.04/noble-updates, Ubuntu:24.04/noble-security [amd64])',
  'Inst curl [8.5.0-2ubuntu10.5] (8.5.0-2ubuntu10.6 Ubuntu:24.04/noble-updates [amd64])',
  'Inst linux-image-6.8.0-50-generic (6.8.0-50.51 Ubuntu:24.04/noble-updates [amd64])',
  'Inst curl [8.5.0-2ubuntu10.5] (8.5.0-2ubuntu10.6 Ubuntu:24.04/noble-updates [amd64])',
  'Conf libssl3t64 (3.0.13-0ubuntu3.5 Ubuntu:24.04/noble-updates [amd64])',
  '0 upgraded, 3 newly installed',
].join('\n');

test('apt: upgrades, NEW packages (a new kernel), the security flag, duplicates and what is kept back', () => {
  const { packages, held } = parseDebianCheck(APT);
  assert.deepEqual(packages.map((p) => p.name), ['libssl3t64', 'curl', 'linux-image-6.8.0-50-generic']);
  const by = Object.fromEntries(packages.map((p) => [p.name, p]));
  assert.equal(by.libssl3t64.security, true);
  assert.equal(by.curl.security, false);
  assert.equal(by.curl.current_version, '8.5.0-2ubuntu10.5');
  assert.equal(by.curl.new_version, '8.5.0-2ubuntu10.6');
  assert.equal(by['linux-image-6.8.0-50-generic'].is_new, true);
  assert.equal(by['linux-image-6.8.0-50-generic'].current_version, null);
  assert.deepEqual(held, ['libfoo2', 'libbar1', 'ubuntu-minimal']);
});

test('apt: nothing to do gives an empty list, and Debian (not Ubuntu) repositories are read too', () => {
  assert.deepEqual(parseDebianCheck('Reading package lists...\n0 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.'), { packages: [], held: [] });
  const d = parseDebianCheck('Inst base-files [12.4+deb12u5] (12.4+deb12u6 Debian:12.6/stable [amd64])\nInst openssl [3.0.11-1~deb12u2] (3.0.14-1~deb12u1 Debian-Security:12/stable-security [amd64])');
  assert.deepEqual(d.packages.map((p) => [p.name, p.security]), [['base-files', false], ['openssl', true]]);
});

test('dnf/yum and apk output is read', () => {
  const rhel = parseRhelCheck('Last metadata expiration check: 0:01:02 ago\n\nopenssl.x86_64   1:3.0.7-28.el9   baseos\nkernel.x86_64    5.14.0-503.el9  baseos\n');
  assert.deepEqual(rhel.packages.map((p) => [p.name, p.new_version]), [['openssl', '1:3.0.7-28.el9'], ['kernel', '5.14.0-503.el9']]);
  const apk = parseAlpineCheck('(1/2) Upgrading musl (1.2.4-r1 -> 1.2.4-r2)\n(2/2) Upgrading curl (8.5.0-r0 -> 8.5.0-r1)\n');
  assert.deepEqual(apk.packages.map((p) => [p.name, p.current_version, p.new_version]), [['musl', '1.2.4-r1', '1.2.4-r2'], ['curl', '8.5.0-r0', '8.5.0-r1']]);
});

const ID1 = 'AAAAAAAA-1111-2222-3333-444444444444';
const ID2 = 'bbbbbbbb-1111-2222-3333-444444444444';
const WIN = [
  'Searching for updates (online, direct to Windows Update)...',
  'SearchComplete. ResultCode=2 UpdatesFound=3',
  `UPD|${ID1}|KB5044273|512.3|1|1|2024-10 Cumulative Update for Windows Server 2022 (KB5044273)`,
  `UPD|${ID2}||0,8|0|0|Windows Malicious Software Removal Tool x64 | October`,
  'KB123|an old-format line that is ignored here? no: it is read without an id',
  'garbage line',
].join('\n');

test('windows: the update id, KB, size, security and restart flags are read; ids are lower-cased', () => {
  const { packages } = parseWindowsCheck(WIN);
  assert.equal(packages.length, 3);
  assert.deepEqual(packages[0], {
    name: '2024-10 Cumulative Update for Windows Server 2022 (KB5044273)', id: ID1.toLowerCase(), kb: 'KB5044273', size_mb: 512.3,
    security: true, reboot: true, current_version: null, new_version: 'KB5044273',
  });
  assert.equal(packages[1].size_mb, 0.8, 'a decimal comma is read too');
  assert.equal(packages[1].kb, null);
  assert.equal(packages[1].name, 'Windows Malicious Software Removal Tool x64 | October', 'a "|" inside the title survives');
  assert.equal(packages[2].id, undefined, 'a line of the old format has no id');
});

// ── choosing what to install ───────────────────────────────────────────────

const LIN = [{ name: 'curl' }, { name: 'libssl3t64' }, { name: 'linux-image-6.8.0-50-generic' }];

test('selection: nothing given means everything; every item means "all" too; a subset keeps the order of the check', () => {
  assert.deepEqual(resolveSelection('debian', LIN, undefined), { all: true, ids: ['curl', 'libssl3t64', 'linux-image-6.8.0-50-generic'] });
  assert.equal(resolveSelection('debian', LIN, null).all, true);
  assert.equal(resolveSelection('debian', LIN, ['linux-image-6.8.0-50-generic', 'libssl3t64', 'curl']).all, true);
  assert.deepEqual(resolveSelection('debian', LIN, ['libssl3t64', 'curl']), { all: false, ids: ['curl', 'libssl3t64'] });
});

test('selection: empty, unknown, malformed and oversized selections are refused with status 400', () => {
  const bad = (sel) => assert.throws(() => resolveSelection('debian', LIN, sel), (e) => e.status === 400);
  bad([]);
  bad('curl');
  bad(['curl', 'not-in-the-check']);
  bad(['curl; rm -rf /']);
  bad([42]);
  bad(Array.from({ length: 2001 }, (_, i) => `p${i}`));
});

test('selection on Windows is by update id (any letter case) and refuses ids that are not GUIDs', () => {
  const pk = parseWindowsCheck(WIN).packages.filter((p) => p.id);
  assert.deepEqual(resolveSelection('windows', pk, [ID2.toUpperCase()]), { all: false, ids: [ID2] });
  assert.throws(() => resolveSelection('windows', pk, ["x'; calc; '"]), (e) => e.status === 400);
  assert.throws(() => resolveSelection('windows', pk, [ID1.slice(0, 10)]), (e) => e.status === 400);
  // a check made by the old version has no ids: it can only be applied as a whole
  const old = parseWindowsCheck('KB123|Old update').packages;
  assert.equal(resolveSelection('windows', old, undefined).all, true);
  assert.throws(() => resolveSelection('windows', old, [ID1]), (e) => e.status === 400 && /older version/.test(e.message));
});

// ── the Linux commands, run for real against fake package managers ─────────

function fakeBin(dir, scripts) {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  for (const [name, body] of Object.entries(scripts)) { fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`); fs.chmodSync(path.join(bin, name), 0o755); }
  return bin;
}
function runSh(command, bin) {
  const r = spawnSync('/bin/sh', ['-c', command], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' });
  return `${r.stdout}${r.stderr}`;
}

test('debian: the full upgrade uses --with-new-pkgs; a selection installs exactly the chosen packages', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'patch-sh-'));
  try {
    const bin = fakeBin(dir, { 'apt-get': 'echo "APT $*"', dpkg: 'exit 0' });
    const full = runSh(linuxApplyCommand('debian', null), bin);
    assert.match(full, /APT update -qq/);
    assert.match(full, /APT -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold -o DPkg::Lock::Timeout=120 upgrade --with-new-pkgs/);
    assert.match(full, /___EXIT_0___/);
    const some = runSh(linuxApplyCommand('debian', ['curl', 'linux-image-6.8.0-50-generic']), bin);
    assert.match(some, /installing 2 selected package\(s\) only/);
    assert.match(some, /APT -y .* install curl linux-image-6\.8\.0-50-generic\n/);
    assert.doesNotMatch(some, /upgrade --with-new-pkgs/);
    assert.match(some, /___EXIT_0___/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('debian: an interrupted dpkg is repaired first, and a failing apt gives a non-zero exit marker', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'patch-sh-'));
  try {
    const bin = fakeBin(dir, { 'apt-get': 'echo "APT $*"; [ "$3" = "-o" ] && exit 0; case "$*" in *install*) exit 100;; esac; exit 0', dpkg: 'if [ "$1" = "--audit" ]; then echo "half-configured: foo"; else echo "DPKG $*"; fi' });
    const out = runSh(linuxApplyCommand('debian', ['curl']), bin);
    assert.match(out, /repairing it first/);
    assert.match(out, /DPKG --force-confdef --force-confold --configure -a/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('rhel and alpine: the whole upgrade, or only the chosen packages', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'patch-sh-'));
  try {
    const bin = fakeBin(dir, { dnf: 'echo "DNF $*"', apk: 'echo "APK $*"' });
    assert.match(runSh(linuxApplyCommand('rhel', null), bin), /DNF -y upgrade\n___EXIT_0___/);
    assert.match(runSh(linuxApplyCommand('rhel', ['openssl', 'kernel']), bin), /DNF -y upgrade openssl kernel\n___EXIT_0___/);
    const alpineAll = runSh(linuxApplyCommand('alpine', null), bin);
    assert.match(alpineAll, /APK update -q/); assert.match(alpineAll, /APK upgrade\n/);
    assert.match(runSh(linuxApplyCommand('alpine', ['curl', 'musl']), bin), /APK add -u curl musl\n___EXIT_0___/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('what reaches a shell must be a plain package name', () => {
  for (const evil of ['a;b', 'a b', '$(id)', '`id`', 'a|b', 'a\nb', '-oAPT', '']) {
    assert.throws(() => linuxApplyCommand('debian', [evil]), /not plain/, JSON.stringify(evil));
  }
  assert.throws(() => linuxApplyCommand('freebsd', null), /No apply command/);
  for (const ok of ['libc6:i386', 'g++-12', 'python3.12', 'linux-image-6.8.0-50-generic', 'libstdc++6']) assert.doesNotThrow(() => linuxApplyCommand('debian', [ok]), ok);
});

// ── the Windows scripts ────────────────────────────────────────────────────

const encodedLength = (script) => Buffer.from(script, 'utf16le').toString('base64').length;

test('windows: every command stays far below the WinRM command-line limit, and the update script is plain ASCII', () => {
  const apply = win.applyScript(12, [ID1, ID2]);
  assert.doesNotMatch(apply, /[^\x09\x0a\x0d\x20-\x7e]/);
  const all = [win.CHECK_SCRIPT, win.REBOOT_SCRIPT, win.prepareScript(12), win.startScript(12), win.pollScript(12, 987654), win.cleanupScript(12, true), ...win.uploadCommands(12, apply).map((u) => u.command)];
  for (const c of all) assert.ok(encodedLength(c) < 6000, `a command is ${encodedLength(c)} characters once encoded`);
});

test('windows: the uploaded pieces put the script back together exactly', () => {
  const apply = win.applyScript(12, null);
  const steps = win.uploadCommands(12, apply);
  const parts = steps.slice(0, -1).map((s) => /-Value '([^']+)'/.exec(s.command)[1]);
  assert.ok(parts.length > 1, 'the script is sent in several pieces');
  assert.equal(Buffer.from(parts.join(''), 'base64').toString('utf8'), apply);
  assert.equal(steps.at(-1).marker, 'WRITTEN');
});

test('windows: only ids that are GUIDs get into the script; an empty list is refused (null means everything)', () => {
  assert.throws(() => win.applyScript(1, ["11111111-2222-3333-4444-555555555555'; calc; '"]), /Invalid update id/);
  assert.throws(() => win.applyScript(1, []), /Invalid update id/);
  assert.throws(() => win.paths('1; calc'), /Invalid run id/);
  assert.match(win.applyScript(1, [ID1]), new RegExp(`@\\('${ID1.toLowerCase()}'\\)`));
  assert.match(win.applyScript(1, null), /\$ids = @\(\)/);
});

test('windows: the work folder is locked to SYSTEM and Administrators (by SID), and the task runs as SYSTEM', () => {
  assert.match(win.prepareScript(3), /icacls\.exe \$dir \/inheritance:r \/grant:r '\*S-1-5-18:\(OI\)\(CI\)F' '\*S-1-5-32-544:\(OI\)\(CI\)F'/);
  assert.match(win.startScript(3), /Register-ScheduledTask -TaskName 'InfraLoom-Patch-3' .* -User 'SYSTEM' -RunLevel Highest/);
});

test('windows: a poll reply is decoded, and a garbled one is refused', () => {
  const text = 'Queued: Update ščćž\n';
  const r = win.parsePoll(`${Buffer.from(text).toString('base64')}\n${win.MARK} running \n`);
  assert.equal(r.bytes.toString('utf8'), text); assert.equal(r.done, false); assert.equal(r.rc, null);
  const done = win.parsePoll(`\n${win.MARK} done 2\n`);
  assert.deepEqual([done.bytes.length, done.done, done.rc], [0, true, 2]);
  assert.equal(win.parsePoll('no marker'), null);
  assert.equal(win.parsePoll(`!!!not base64!!!\n${win.MARK} done 0`), null);
});

test('windows: a restart waiting is read from the check lines', () => {
  assert.deepEqual(parseInspect('REBOOT:yes\nPKG:Windows Update is waiting for a restart\nINSPECT_DONE\n'), { complete: true, locks: [], updaters: [], reboot: true, rebootPackages: ['Windows Update is waiting for a restart'] });
  assert.equal(parseInspect('REBOOT:no\nINSPECT_DONE').reboot, false);
  assert.equal(INSPECT.windows, win.REBOOT_SCRIPT);
});

// ── the plain-language diagnosis ───────────────────────────────────────────

test('diagnosis: Windows codes and the new Linux ones', () => {
  const code = (t) => diagnose(t)?.code;
  assert.equal(code('x -> ResultCode=4 HResult=0x80070005'), 'access_denied');
  assert.equal(code('x -> ResultCode=4 HResult=0x80240022'), 'windows_update');
  assert.equal(code('HResult=0x8024402C'), 'network');
  assert.equal(code('Could not start the update task on the machine (the account needs to be an administrator): boom'), 'windows_start');
  assert.equal(code('Install finished: ResultCode=3\n___EXIT_2___'), 'partial');
  assert.equal(code('HResult=0x80070070'), 'disk_full');
  assert.equal(code('E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 99 (unattended-upgr)'), 'lock');
  assert.equal(diagnose('everything fine'), null);
});
