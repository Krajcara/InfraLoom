'use strict';

// Restarting a machine after patching: the commands, and how to tell that it really restarted.
//
// "Did it restart" is answered by a boot marker read before and after: on Linux the kernel's boot id plus the start time
// of PID 1 (a container shares the host's boot id, but its PID 1 starts again when the container restarts); on Windows
// the last boot time. A different marker = a new boot. The marker is read with the same transport as the patching itself.
//
// Nothing here takes free text: every command is fixed, the only variable is the Windows /f switch.

const BOOT_SH = 'echo "BOOT:$(cat /proc/sys/kernel/random/boot_id 2>/dev/null)-$(awk \'{print $22}\' /proc/1/stat 2>/dev/null)"';
const BOOT_PS = `$ErrorActionPreference = 'Stop'
Write-Output ('BOOT:' + (Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString('o'))`;

const BOOT_COMMANDS = { debian: BOOT_SH, rhel: BOOT_SH, alpine: BOOT_SH, windows: BOOT_PS };

/** Reads the boot marker out of a command's output, or null. */
function parseBoot(stdout) {
  const m = /BOOT:([0-9A-Za-z:.\-]{8,80})/.exec(String(stdout || ''));
  return m ? m[1] : null;
}

/** The command that starts the restart. It returns at once; the machine goes down a few seconds later. */
function restartCommand(osFamily, { force = false } = {}) {
  if (osFamily === 'windows') {
    return [
      "$ErrorActionPreference = 'Continue'",
      `shutdown.exe /r /t 15 /d p:2:17 /c "InfraLoom: restart after updates"${force ? ' /f' : ''} 2>&1 | Out-String | Write-Output`,
      "if ($LASTEXITCODE -eq 0) { Write-Output 'RESTART_SCHEDULED' } else { Write-Output \"RESTART_FAILED $LASTEXITCODE\" }",
    ].join('\n');
  }
  if (['debian', 'rhel', 'alpine'].includes(osFamily)) {
    // Detached, so the restart does not take down the command that asked for it (QEMU agent, pct exec and SSH all wait for it).
    return 'setsid nohup sh -c "sleep 3; systemctl reboot || reboot || /sbin/reboot" >/dev/null 2>&1 </dev/null & echo RESTART_SCHEDULED';
  }
  throw new Error(`Cannot restart a machine of this kind: ${osFamily}`);
}

const restartAccepted = (stdout) => /RESTART_SCHEDULED/.test(String(stdout || ''));

/** `at` as the user gave it (ISO 8601 with a time zone). Returns { iso } or { error }. */
function parseWhen(at, now = Date.now(), { maxDays = 30, pastSlackMs = 60000 } = {}) {
  if (typeof at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(at)) return { error: 'A restart time is required (ISO 8601 date and time).' };
  const t = Date.parse(at);
  if (!Number.isFinite(t)) return { error: 'The restart time is not a valid date.' };
  if (t < now - pastSlackMs) return { error: 'The restart time is in the past.' };
  if (t > now + maxDays * 86400000) return { error: `The restart time is more than ${maxDays} days away.` };
  return { iso: new Date(Math.max(t, now)).toISOString() };
}

module.exports = { BOOT_COMMANDS, parseBoot, restartCommand, restartAccepted, parseWhen };
