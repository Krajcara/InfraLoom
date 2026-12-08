'use strict';

// Reads the output of the "check for updates" command of each OS into a list of pending items.
// Every parser returns { packages: [...], held: [names] }. A package is
//   { name, current_version, new_version, security, is_new }       (Linux)
//   { name, id, kb, size_mb, security, reboot, current_version, new_version }   (Windows; id = Windows Update id)

const { GUID_RE } = require('./patchSelect');

/** `apt-get -s upgrade --with-new-pkgs`:
 *    Inst libssl3 [3.0.13-1] (3.0.14-1 Ubuntu:24.04/noble-updates, Ubuntu:24.04/noble-security [amd64])
 *    Inst linux-image-6.8.0-50-generic (6.8.0-50.51 Ubuntu:24.04/noble-updates [amd64])      <- a NEW package, no [old]
 *  and, when apt holds something back:
 *    The following packages have been kept back:
 *      libfoo libbar */
function parseDebianCheck(out) {
  const packages = [];
  const seen = new Set();
  const re = /^Inst\s+(\S+)(?:\s+\[([^\]]*)\])?\s+\((\S+)\s*([^[)]*)/gm;
  let m;
  while ((m = re.exec(out))) {
    if (seen.has(m[1])) continue;
    seen.add(m[1]);
    packages.push({ name: m[1], current_version: m[2] || null, new_version: m[3], security: /security/i.test(m[4] || ''), is_new: !m[2] });
  }
  const held = [];
  const lines = String(out).split('\n');
  const at = lines.findIndex((l) => /^The following packages have been kept back:/.test(l));
  if (at >= 0) {
    for (let i = at + 1; i < lines.length && /^\s+\S/.test(lines[i]); i++) held.push(...lines[i].trim().split(/\s+/));
  }
  return { packages, held };
}

/** dnf/yum check-update: "name.arch  version  repo" lines. */
function parseRhelCheck(out) {
  const packages = [];
  for (const line of String(out).split('\n')) {
    const m = line.match(/^(\S+)\.(\S+)\s+(\S+)\s+(\S+)\s*$/);
    if (m && !/^(Last metadata|Obsoleting|Security:)/.test(line)) packages.push({ name: m[1], current_version: null, new_version: m[3], security: false, is_new: false });
  }
  return { packages, held: [] };
}

/** apk upgrade --simulate: "(1/3) Upgrading pkgname (oldver -> newver)". */
function parseAlpineCheck(out) {
  const packages = [];
  const re = /^(?:\(\d+\/\d+\)\s+)?Upgrading\s+(\S+)\s+\(([^\s]+)\s*->\s*([^)\s]+)\)/gm;
  let m;
  while ((m = re.exec(out))) packages.push({ name: m[1], current_version: m[2], new_version: m[3], security: false, is_new: false });
  return { packages, held: [] };
}

/** Windows: one line per update, written by our own search script (see windowsUpdate.js):
 *    UPD|<UpdateID>|<KB or empty>|<size in MB>|<security 0/1>|<needs restart 0/1>|<title>
 *  Older InfraLoom versions wrote "KB123|Title"; those lines are still read (without an id, so they cannot be picked one by one). */
function parseWindowsCheck(out) {
  const packages = [];
  for (const line of String(out).split('\n')) {
    const l = line.trim();
    const parts = l.split('|');
    if (parts[0] === 'UPD' && parts.length >= 7 && GUID_RE.test(parts[1])) {
      const mb = parseFloat(parts[3].replace(',', '.'));
      packages.push({
        name: parts.slice(6).join('|').trim(), id: parts[1].toLowerCase(), kb: parts[2] || null, size_mb: Number.isFinite(mb) ? mb : null,
        security: parts[4] === '1', reboot: parts[5] === '1', current_version: null, new_version: parts[2] || null,
      });
      continue;
    }
    const old = l.match(/^(KB\d+|N\/A)\|(.+)$/);
    if (old) packages.push({ name: old[2].trim(), kb: old[1] === 'N/A' ? null : old[1], current_version: null, new_version: old[1] });
  }
  return { packages, held: [] };
}

const PARSERS = { debian: parseDebianCheck, rhel: parseRhelCheck, alpine: parseAlpineCheck, windows: parseWindowsCheck };

module.exports = { parseDebianCheck, parseRhelCheck, parseAlpineCheck, parseWindowsCheck, PARSERS };
