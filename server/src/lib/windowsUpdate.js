'use strict';

// Windows Update for patch management.
//
// Searching works from a remote (WinRM) session. INSTALLING does not: the Windows Update Agent refuses Download() and
// Install() from a remote session with 0x80070005 (access denied). So the install runs as a scheduled task under the SYSTEM
// account, writes a log file, and InfraLoom follows that log with short WinRM calls. As on Linux, this also means a lost
// connection (or a restart of InfraLoom) does not interrupt the update.
//
// Everything that reaches PowerShell is either fixed text or an update id that matched a strict GUID pattern.

const { StringDecoder } = require('node:string_decoder');
const { GUID_RE } = require('./patchSelect');

const DIR = 'C:\\ProgramData\\InfraLoom';
const MARK = '@@INFRALOOM@@';
const CHUNK = 1200;        // base64 characters per upload call (a WinRM command line must stay well below ~8000 characters once encoded)
const POLL_BYTES = 65536;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function paths(runId) {
  if (!Number.isInteger(Number(runId)) || Number(runId) < 0) throw new Error('Invalid run id');
  const id = Number(runId);
  return { dir: DIR, script: `${DIR}\\patch-${id}.ps1`, b64: `${DIR}\\patch-${id}.b64`, log: `${DIR}\\patch-${id}.log`, rc: `${DIR}\\patch-${id}.rc`, task: `InfraLoom-Patch-${id}` };
}

/** The search ("check for updates"). One line per update, see parseWindowsCheck. Direct to Windows Update, as before. */
const CHECK_SCRIPT = `
$ErrorActionPreference = 'Stop'
try {
  $session = New-Object -ComObject Microsoft.Update.Session
  $session.ClientApplicationID = 'InfraLoom'
  $searcher = $session.CreateUpdateSearcher()
  $searcher.Online = $true
  $searcher.ServerSelection = 2
  Write-Output "Searching for updates (online, direct to Windows Update)..."
  $result = $searcher.Search("IsInstalled=0 and Type='Software' and IsHidden=0")
  Write-Output "SearchComplete. ResultCode=$($result.ResultCode) UpdatesFound=$($result.Updates.Count)"
  foreach ($u in $result.Updates) {
    $kb = ''
    if ($u.KBArticleIDs.Count -gt 0) { $kb = 'KB' + $u.KBArticleIDs.Item(0) }
    $sec = 0
    foreach ($c in $u.Categories) { if ($c.Name -match 'Security') { $sec = 1 } }
    $rb = 0
    if ($u.InstallationBehavior.RebootBehavior -gt 0) { $rb = 1 }
    $mb = [math]::Round($u.MaxDownloadSize / 1MB, 1).ToString([Globalization.CultureInfo]::InvariantCulture)
    $t = ($u.Title -replace '[\\r\\n|]', ' ')
    Write-Output ('UPD|{0}|{1}|{2}|{3}|{4}|{5}' -f $u.Identity.UpdateID, $kb, $mb, $sec, $rb, $t)
  }
} catch {
  Write-Output "___SEARCH_FAILED___ $($_.Exception.Message)"
}
`.trim();

/** Does the machine wait for a restart? Same REBOOT:/PKG:/INSPECT_DONE lines as the Linux check (see patchInspect.js). */
const REBOOT_SCRIPT = `
$why = @()
if (Test-Path 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\WindowsUpdate\\Auto Update\\RebootRequired') { $why += 'Windows Update is waiting for a restart' }
if (Test-Path 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Component Based Servicing\\RebootPending') { $why += 'Component servicing is waiting for a restart' }
if ($why.Count -gt 0) { Write-Output 'REBOOT:yes'; foreach ($w in $why) { Write-Output ('PKG:' + $w) } } else { Write-Output 'REBOOT:no' }
Write-Output 'INSPECT_DONE'
`.trim();

/** The script the scheduled task runs (as SYSTEM). ids = null installs everything that is pending, otherwise only those updates.
 * Exit code: 0 all installed, 2 some were not installed, 1 failed. It writes the log, then the exit code to the .rc file. */
function applyScript(runId, ids) {
  const p = paths(runId);
  if (ids !== null && ids !== undefined) {
    if (!Array.isArray(ids) || ids.length === 0 || ids.some((i) => !GUID_RE.test(i))) throw new Error('Invalid update id');
  }
  const idList = (ids || []).map((i) => `'${i.toLowerCase()}'`).join(',');
  return `
$ErrorActionPreference = 'Stop'
$log = '${p.log}'
$rcf = '${p.rc}'
$enc = New-Object System.Text.UTF8Encoding($false)
function L($m) { [IO.File]::AppendAllText($log, ('[{0}] {1}' -f (Get-Date -Format 'HH:mm:ss'), $m) + [Environment]::NewLine, $enc) }
$code = 1
try {
  $ids = @(${idList})
  L 'InfraLoom: Windows Update running as SYSTEM, run ${Number(runId)}'
  $session = New-Object -ComObject Microsoft.Update.Session
  $session.ClientApplicationID = 'InfraLoom'
  $searcher = $session.CreateUpdateSearcher()
  $searcher.Online = $true
  $searcher.ServerSelection = 2
  L 'Searching for updates...'
  $result = $searcher.Search("IsInstalled=0 and Type='Software' and IsHidden=0")
  $coll = New-Object -ComObject Microsoft.Update.UpdateColl
  $found = @()
  foreach ($u in $result.Updates) {
    $uid = $u.Identity.UpdateID
    if ($ids.Count -eq 0 -or $ids -contains $uid) {
      if (-not $u.EulaAccepted) { $u.AcceptEula() }
      [void]$coll.Add($u)
      $found += $uid.ToLower()
      L ('Queued: ' + $u.Title)
    }
  }
  foreach ($want in $ids) { if ($found -notcontains $want) { L ('Not offered any more, skipped: ' + $want) } }
  if ($coll.Count -eq 0) {
    L 'No updates to install'
    $code = 0
  } else {
    L ('Downloading ' + $coll.Count + ' update(s)...')
    $downloader = $session.CreateUpdateDownloader()
    $downloader.Updates = $coll
    $dr = $downloader.Download()
    L ('Download finished: ResultCode=' + $dr.ResultCode)
    $inst = New-Object -ComObject Microsoft.Update.UpdateColl
    for ($k = 0; $k -lt $coll.Count; $k++) {
      if ($coll.Item($k).IsDownloaded) { [void]$inst.Add($coll.Item($k)) } else { L ('NOT DOWNLOADED: ' + $coll.Item($k).Title) }
    }
    if ($inst.Count -eq 0) {
      L 'None of the updates could be downloaded'
      $code = 1
    } else {
      L ('Installing ' + $inst.Count + ' update(s)...')
      $installer = $session.CreateUpdateInstaller()
      $installer.Updates = $inst
      $ir = $installer.Install()
      for ($k = 0; $k -lt $inst.Count; $k++) {
        $x = $ir.GetUpdateResult($k)
        L ('  ' + $inst.Item($k).Title + ' -> ResultCode=' + $x.ResultCode + ' HResult=0x' + ('{0:X8}' -f $x.HResult))
      }
      L ('Install finished: ResultCode=' + $ir.ResultCode)
      if ($ir.RebootRequired) { L 'REBOOT REQUIRED to finish installing updates.' }
      if ($ir.ResultCode -eq 2) { $code = 0 } elseif ($ir.ResultCode -eq 3) { $code = 2 } else { $code = 1 }
      if ($inst.Count -lt $coll.Count -and $code -eq 0) { $code = 2 }
    }
  }
} catch {
  L ('ERROR: ' + $_.Exception.Message + ' (HResult=0x' + ('{0:X8}' -f $_.Exception.HResult) + ')')
  $code = 1
}
L "___EXIT_$($code)___"
[IO.File]::WriteAllText($rcf, [string]$code, $enc)
`.trim();
}

// ── the four short commands around the install ─────────────────────────────

/** Creates the working folder (SYSTEM and Administrators only — a script that SYSTEM executes must not be writable by
 * anyone else) and clears leftovers of this run. SIDs, not names: the names are translated on non-English Windows. */
function prepareScript(runId) {
  const p = paths(runId);
  return `
$ErrorActionPreference = 'Stop'
$dir = '${p.dir}'
if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir | Out-Null }
& icacls.exe $dir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
if ($LASTEXITCODE -ne 0) { throw "could not restrict access to $dir (icacls exit $LASTEXITCODE)" }
Remove-Item -Force -ErrorAction SilentlyContinue '${p.log}','${p.rc}','${p.script}','${p.b64}'
Write-Output 'PREPARED'
`.trim();
}

/** The script goes up in small base64 pieces: one call would exceed the length WinRM accepts for a command. */
function uploadCommands(runId, scriptText) {
  const p = paths(runId);
  if (/[^\x09\x0a\x0d\x20-\x7e]/.test(scriptText)) throw new Error('The update script must be plain ASCII');
  const b64 = Buffer.from(scriptText, 'utf8').toString('base64');
  const cmds = [];
  for (let i = 0; i < b64.length; i += CHUNK) {
    cmds.push({ command: `Add-Content -LiteralPath '${p.b64}' -Value '${b64.slice(i, i + CHUNK)}' -NoNewline -Encoding Ascii`, marker: '' });
  }
  cmds.push({ command: `$t = [IO.File]::ReadAllText('${p.b64}'); [IO.File]::WriteAllBytes('${p.script}', [Convert]::FromBase64String($t)); Remove-Item -Force '${p.b64}'; Write-Output 'WRITTEN'`, marker: 'WRITTEN' });
  return cmds;
}

function startScript(runId) {
  const p = paths(runId);
  return `
$ErrorActionPreference = 'Stop'
$a = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${p.script}"'
$st = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 6)
Register-ScheduledTask -TaskName '${p.task}' -Action $a -Settings $st -User 'SYSTEM' -RunLevel Highest -Force | Out-Null
Start-ScheduledTask -TaskName '${p.task}'
Write-Output 'STARTED:task'
`.trim();
}

/** Reads the next piece of the log (as base64, so the encoding of the console does not matter) and says whether the task is done. */
function pollScript(runId, offset) {
  const p = paths(runId);
  const off = Math.max(0, Math.floor(Number(offset) || 0));
  return `
$d = 'running'
if (Test-Path '${p.rc}') { $d = 'done' }
$s = ''
if (Test-Path '${p.log}') {
  $fs = [IO.File]::Open('${p.log}', 'Open', 'Read', 'ReadWrite')
  [void]$fs.Seek(${off}, 'Begin')
  $buf = New-Object byte[] ${POLL_BYTES}
  $n = $fs.Read($buf, 0, $buf.Length)
  $fs.Close()
  if ($n -gt 0) { $s = [Convert]::ToBase64String($buf, 0, $n) }
}
$rc = ''
if (Test-Path '${p.rc}') { $rc = (Get-Content -LiteralPath '${p.rc}' -Raw).Trim() }
Write-Output $s
Write-Output "${MARK} $d $rc"
`.trim();
}

/** @returns {{bytes: Buffer, done: boolean, rc: number|null}|null} null for an unreadable reply */
function parsePoll(stdout) {
  const s = String(stdout);
  const i = s.lastIndexOf(MARK);
  if (i < 0) return null;
  const tail = s.slice(i + MARK.length).trim().split(/\s+/).filter(Boolean);
  const data = s.slice(0, i).replace(/\s+/g, '');
  if (data && !/^[A-Za-z0-9+/=]+$/.test(data)) return null;
  const rcText = tail[1];
  return { bytes: data ? Buffer.from(data, 'base64') : Buffer.alloc(0), done: tail[0] === 'done', rc: rcText !== undefined && /^-?\d+$/.test(rcText) ? Number(rcText) : null };
}

function cleanupScript(runId, keepLog) {
  const p = paths(runId);
  return `Unregister-ScheduledTask -TaskName '${p.task}' -Confirm:$false -ErrorAction SilentlyContinue; Remove-Item -Force -ErrorAction SilentlyContinue '${p.script}','${p.rc}'${keepLog ? '' : `,'${p.log}'`}`;
}

/** Installs the updates (ids, or everything when null) and follows the log. Same contract as detachedRun.runDetached:
 * @returns {{stdout: string, stderr: string, exitCode: number}} — stdout is the whole log. */
async function runWindowsUpdate({ exec, runId, ids = null, emit = () => {}, pollMs = 5000, maxPollFailures = 60, maxMs = 6 * 3600000 }) {
  const need = async (command, marker, what) => {
    let r;
    try { r = await exec(command, { timeoutMs: 90000 }); } catch (err) { throw new Error(`${what}: ${err.message}`); }
    if (!String(r.stdout).includes(marker)) throw new Error(`${what}: ${(r.stderr || r.stdout || 'no output').trim().slice(0, 300)}`);
    return r;
  };
  await need(prepareScript(runId), 'PREPARED', 'Could not prepare the machine for the update');
  for (const step of uploadCommands(runId, applyScript(runId, ids))) await need(step.command, step.marker, 'Could not copy the update script to the machine');
  await need(startScript(runId), 'STARTED:task', 'Could not start the update task on the machine (the account needs to be an administrator)');

  const decoder = new StringDecoder('utf8');
  const t0 = Date.now();
  let offset = 0;
  let log = '';
  let failures = 0;
  for (;;) {
    let reply = null;
    try {
      reply = parsePoll((await exec(pollScript(runId, offset), { timeoutMs: 90000 })).stdout);
      if (!reply) throw new Error('unreadable status reply');
      failures = 0;
    } catch (err) {
      failures += 1;
      if (failures > maxPollFailures) {
        const e = new Error(`Lost contact with the machine while the update was running (${err.message})`);
        e.diagnosis = {
          code: 'agent_lost', title: 'Lost contact with the machine during the update', detail: err.message,
          hint: `The update runs on the machine itself and keeps going; its log is ${paths(runId).log}. Do not start another run until it has finished.`,
        };
        throw e;
      }
    }
    if (reply) {
      if (reply.bytes.length) {
        const text = decoder.write(reply.bytes);
        offset += reply.bytes.length;
        log += text;
        if (text) emit(text);
        continue; // more may be waiting: read again straight away
      }
      if (reply.done && failures === 0) {
        const m = [...log.matchAll(/___EXIT_(\d+)___/g)].pop();
        const exitCode = m ? Number(m[1]) : (reply.rc ?? -1);
        // the log of a FAILED run stays on the machine for whoever has to look at it
        exec(cleanupScript(runId, exitCode !== 0), { timeoutMs: 60000 }).catch(() => {});
        return { stdout: log, stderr: '', exitCode };
      }
    }
    if (Date.now() - t0 > maxMs) {
      const e = new Error(`The update was still running after ${Math.round(maxMs / 60000)} minutes`);
      e.diagnosis = { code: 'timeout', title: 'The update took too long', detail: `${Math.round(maxMs / 60000)} minutes`, hint: `It may still be running on the machine (log: ${paths(runId).log}). Check it there before starting another run.` };
      throw e;
    }
    await sleep(pollMs);
  }
}

module.exports = { DIR, MARK, paths, CHECK_SCRIPT, REBOOT_SCRIPT, applyScript, prepareScript, uploadCommands, startScript, pollScript, parsePoll, cleanupScript, runWindowsUpdate };
