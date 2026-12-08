'use strict';

// Which of the pending updates get installed, and the commands that install exactly those.
//
// What reaches a shell (or PowerShell) here is only ever a value that passed a strict pattern AND is one of the ids
// from the check the administrator looked at — never free text from the request.

// Debian/Alpine/RPM package names: letters, digits and + . _ : ~ - (":" for a multi-arch "libc6:i386").
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9+._:~-]{0,199}$/;
const GUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const MAX_SELECTED = 2000;

/** The id that identifies one pending item: the update GUID on Windows, the package name elsewhere. */
function itemId(osFamily, pkg) {
  return osFamily === 'windows' ? (pkg.id || null) : (pkg.name || null);
}

function validId(osFamily, id) {
  return typeof id === 'string' && (osFamily === 'windows' ? GUID_RE.test(id) : NAME_RE.test(id));
}

/** Turns the request's "selected" into what to install.
 *  - selected undefined/null          → everything that was pending ({ all: true })
 *  - selected = every pending item    → also { all: true } (the plain full upgrade is the better-tested path)
 *  - selected = a subset              → { all: false, ids: [...] } in the order of the check
 * Throws an Error with .status = 400 when nothing is selected or something was not in the check. */
function resolveSelection(osFamily, packages, selected) {
  const pending = (packages || []).map((p) => itemId(osFamily, p)).filter(Boolean);
  if (selected === undefined || selected === null) return { all: true, ids: pending };

  const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
  if (!Array.isArray(selected)) throw bad('selected must be a list');
  if (selected.length > MAX_SELECTED) throw bad('Too many items selected');
  if (selected.length === 0) throw bad('Select at least one update to install');

  const known = new Set(pending);
  if (osFamily === 'windows' && known.size === 0 && (packages || []).length) {
    throw bad('This check was made by an older version and has no update ids — run "Check for updates" again to choose updates one by one');
  }
  const wanted = new Set();
  for (const id of selected) {
    if (!validId(osFamily, id)) throw bad('Invalid item in the selection');
    const key = osFamily === 'windows' ? id.toLowerCase() : id;
    if (![...known].some((k) => (osFamily === 'windows' ? k.toLowerCase() === key : k === key))) throw bad('An item in the selection was not part of this check — run the check again');
    wanted.add(key);
  }
  const ids = pending.filter((k) => wanted.has(osFamily === 'windows' ? k.toLowerCase() : k));
  return { all: ids.length === pending.length, ids };
}

// ── Linux commands ─────────────────────────────────────────────────────────
// One line of plain POSIX sh without single quotes: it is wrapped differently by each transport (QEMU agent,
// `pct exec`, SSH) and then written to a script file by the detached runner.

/** Debian/Ubuntu. `ids` null = the full upgrade; a list = `apt-get install <those>`.
 *  - `upgrade --with-new-pkgs` lets apt install the NEW packages an upgrade needs. Without it a new kernel (a new package
 *    name, linux-image-X.Y.Z) is "kept back" forever and the machine never gets it.
 *  - A selection uses plain `install`, not `--only-upgrade`: the selection can contain such new packages, and
 *    `install` upgrades a package that is already there. A selected package may pull in the dependencies it needs. */
function debianUpgrade(ids) {
  return [
    'export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a',
    // DPkg::Lock::Timeout: apt waits for the dpkg lock (up to 2 min) instead of failing the moment something else holds it —
    // covers the race between InfraLoom's own check and the start of apt. (apt-get update uses another lock, see waitForPackageManagers.)
    'O="-o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold -o DPkg::Lock::Timeout=120"',
    // apt refuses to run when dpkg left a journal in /var/lib/dpkg/updates (the exact "dpkg was interrupted"
    // error); half-configured packages (dpkg --audit) are the other flavour of the same problem.
    'if [ -n "$(dpkg --audit 2>/dev/null)" ] || ls /var/lib/dpkg/updates 2>/dev/null | grep -q "^[0-9][0-9]*$"',
    'then echo "[InfraLoom] dpkg was left half-configured by an interrupted run - repairing it first (dpkg --configure -a)"',
    'dpkg --force-confdef --force-confold --configure -a 2>&1 && apt-get -y -f $O install 2>&1 || { echo "___EXIT_$?___"; exit 1; }',
    'fi',
    'apt-get update -qq 2>&1',
    ids ? `echo "[InfraLoom] installing ${ids.length} selected package(s) only"; apt-get -y $O install ${ids.join(' ')} 2>&1` : 'apt-get -y $O upgrade --with-new-pkgs 2>&1',
    'echo "___EXIT_$?___"',
  ].join('; ');
}

function rhelUpgrade(ids) {
  const what = ids ? ` ${ids.join(' ')}` : '';
  const note = ids ? `echo "[InfraLoom] installing ${ids.length} selected package(s) only"; ` : '';
  return `${note}if command -v dnf >/dev/null 2>&1; then dnf -y upgrade${what} 2>&1; else yum -y upgrade${what} 2>&1; fi; echo "___EXIT_$?___"`;
}

function alpineUpgrade(ids) {
  const note = ids ? `echo "[InfraLoom] installing ${ids.length} selected package(s) only"; ` : '';
  // `apk add -u <names>` is the documented way to upgrade only some packages.
  return `${note}apk update -q 2>&1; ${ids ? `apk add -u ${ids.join(' ')}` : 'apk upgrade'} 2>&1; echo "___EXIT_$?___"`;
}

/** @param {string} osFamily debian | rhel | alpine
 *  @param {string[]|null} ids names to install, or null for everything */
function linuxApplyCommand(osFamily, ids) {
  if (ids) for (const id of ids) if (!NAME_RE.test(id)) throw new Error(`Refusing a package name that is not plain: ${String(id).slice(0, 40)}`);
  if (osFamily === 'debian') return debianUpgrade(ids);
  if (osFamily === 'rhel') return rhelUpgrade(ids);
  if (osFamily === 'alpine') return alpineUpgrade(ids);
  throw new Error(`No apply command for OS family: ${osFamily}`);
}

module.exports = { NAME_RE, GUID_RE, itemId, validId, resolveSelection, linuxApplyCommand, debianUpgrade };
