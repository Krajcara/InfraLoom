'use strict';

// A minimal fake WinRM endpoint (HTTP, Basic auth) for tests: opens a shell, takes a PowerShell command, answers by what the script is.
const http = require('node:http');

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');

async function startFakeWinrm({ user = 'admin', pass = 'secret', admin = true, updates = [], failWith = null } = {}) {
  const seen = { scripts: [], auth: [] };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      seen.auth.push(req.headers.authorization || '');
      const want = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
      if (req.headers.authorization !== want) { res.statusCode = 401; return res.end('unauthorized'); }
      if (failWith) { res.statusCode = failWith; return res.end('refused'); }
      res.setHeader('content-type', 'application/soap+xml');
      if (body.includes('transfer/Create')) return res.end('<rsp:ShellId>SHELL1</rsp:ShellId>');
      if (body.includes('transfer/Delete')) return res.end('<ok/>');
      if (body.includes('shell/Command')) {
        const m = /-EncodedCommand ([A-Za-z0-9+/=]+)</.exec(body);
        const script = m ? Buffer.from(m[1], 'base64').toString('utf16le') : '';
        seen.scripts.push(script);
        seen.last = script;
        return res.end('<rsp:CommandId>CMD1</rsp:CommandId>');
      }
      if (body.includes('shell/Receive')) {
        const s = seen.last || '';
        let out = 'REBOOT:no\nINSPECT_DONE\n';
        if (s.includes('INFRALOOM_PROBE')) out = `INFRALOOM_PROBE|WS01|Microsoft Windows Server 2022 Standard|10.0.20348|${admin ? 'True' : 'False'}|Running\n`;
        else if (s.includes('Searching for updates')) out = `SearchComplete. ResultCode=2 UpdatesFound=${updates.length}\n${updates.map((u) => `UPD|${u.id}|${u.kb}|${u.mb}|${u.sec ? 1 : 0}|${u.reboot ? 1 : 0}|${u.title}`).join('\n')}\n`;
        return res.end(`<rsp:Stream Name="stdout" CommandId="CMD1">${b64(out)}</rsp:Stream><rsp:CommandState CommandId="CMD1" State="http://schemas.microsoft.com/wbem/wsman/1/windows/shell/CommandState/Done"><rsp:ExitCode>0</rsp:ExitCode></rsp:CommandState>`);
      }
      res.statusCode = 400; res.end('?');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, seen, stop: () => server.close() };
}

module.exports = { startFakeWinrm };
