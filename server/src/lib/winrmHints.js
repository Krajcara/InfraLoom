'use strict';

// What to tell a person when a WinRM connection to a standalone Windows machine fails, and the PowerShell that prepares a machine for it.

/** One plain-language hint for a WinRM error message, or null when nothing specific is known. */
function winrmHint(message, { https = false, port = null } = {}) {
  const m = String(message || '');
  const where = port ? ` (port ${port})` : '';
  if (/HTTP 401/i.test(m)) return 'The machine rejected the login. Check the user name and password (a domain account is DOMAIN\\user). InfraLoom signs in with Basic authentication, which is off by default on Windows: on the machine run  Set-Item WSMan:\\localhost\\Service\\Auth\\Basic -Value $true';
  if (/HTTP 403/i.test(m)) return https
    ? 'The machine refused the request. Check that the account is an administrator of that machine.'
    : 'The machine refuses unencrypted WinRM. Either allow it (Set-Item WSMan:\\localhost\\Service\\AllowUnencrypted -Value $true) or tick "Use HTTPS" and use port 5986.';
  if (/ECONNREFUSED/i.test(m)) return `Nothing is listening${where}. Enable WinRM on the machine (Enable-PSRemoting -Force) — plain HTTP uses port 5985, HTTPS needs a listener on 5986.`;
  if (/ETIMEDOUT|ESOCKETTIMEDOUT|timeout|EHOSTUNREACH|ENETUNREACH/i.test(m)) return `The machine did not answer${where}. It may be off, or a firewall blocks WinRM (Windows Firewall rule "Windows Remote Management").`;
  if (/ENOTFOUND|EAI_AGAIN/i.test(m)) return 'The host name does not resolve. Use the machine\'s IP address or fix the DNS record.';
  if (/wrong version number|EPROTO|SSL routines|ssl3_get_record/i.test(m)) return https
    ? 'The port does not speak HTTPS. Plain WinRM is on 5985; HTTPS (5986) needs a listener with a certificate.'
    : 'The port answered with TLS. Tick "Use HTTPS" (port 5986).';
  if (/socket hang up|ECONNRESET/i.test(m)) return https
    ? 'The connection was closed during the TLS handshake. The HTTPS listener may be missing or have no usable certificate.'
    : 'The connection was closed. If this port is the HTTPS listener (5986), tick "Use HTTPS".';
  return null;
}

/** PowerShell to run on the machine (as administrator). */
const SETUP_HTTP = [
  'Enable-PSRemoting -Force',
  'Set-Item WSMan:\\localhost\\Service\\Auth\\Basic -Value $true',
  'Set-Item WSMan:\\localhost\\Service\\AllowUnencrypted -Value $true',
].join('\n');

const SETUP_HTTPS = [
  'Enable-PSRemoting -Force',
  'Set-Item WSMan:\\localhost\\Service\\Auth\\Basic -Value $true',
  '$c = New-SelfSignedCertificate -DnsName $env:COMPUTERNAME -CertStoreLocation Cert:\\LocalMachine\\My -NotAfter (Get-Date).AddYears(5)',
  'New-Item -Path WSMan:\\localhost\\Listener -Transport HTTPS -Address * -CertificateThumbPrint $c.Thumbprint -Force',
  'New-NetFirewallRule -DisplayName "WinRM HTTPS" -Direction Inbound -LocalPort 5986 -Protocol TCP -Action Allow',
].join('\n');

/** A look at the machine, one line, used by "Test connection". */
const PROBE_SCRIPT = `$ErrorActionPreference = 'Stop'
$os = Get-CimInstance Win32_OperatingSystem
$wu = Get-Service wuauserv -ErrorAction SilentlyContinue
$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
Write-Output ('INFRALOOM_PROBE|' + $env:COMPUTERNAME + '|' + $os.Caption + '|' + $os.Version + '|' + $admin + '|' + $(if ($wu) { $wu.Status } else { 'missing' }))`;

function parseProbe(out) {
  const m = /INFRALOOM_PROBE\|([^|\r\n]*)\|([^|\r\n]*)\|([^|\r\n]*)\|([^|\r\n]*)\|([^|\r\n]*)/.exec(String(out || ''));
  if (!m) return null;
  return { computer: m[1].trim(), os: m[2].trim(), version: m[3].trim(), admin: /^true$/i.test(m[4].trim()), updateService: m[5].trim() };
}

module.exports = { winrmHint, SETUP_HTTP, SETUP_HTTPS, PROBE_SCRIPT, parseProbe };
