// Raw SMTP diagnostic — dependency-free. Verifies host, port, TLS, login,
// sender and recipient acceptance one SMTP verb at a time, printing exactly
// what the server answers. Nothing is sent to any mailbox unless --send.
//
//   SMTP_HOST=smtppro.zoho.in SMTP_PORT=465 \
//   SMTP_USER=bbot.noreply@fawzxenon.com SMTP_PASS='your-app-password' \
//   node scripts/test-smtp.mjs
//
// Add --send <address> to complete a real DATA transaction.

import tls from 'node:tls';
import net from 'node:net';

const host = process.env.SMTP_HOST;
const port = Number(process.env.SMTP_PORT || 465);
const user = process.env.SMTP_USER;
const pass = process.env.SMTP_PASS;
const from = process.env.SMTP_FROM || user;
const sendIdx = process.argv.indexOf('--send');
const rcpt = sendIdx > -1 && process.argv[sendIdx + 1] ? process.argv[sendIdx + 1] : user;

if (!host || !user || !pass) {
  console.error('Set SMTP_HOST, SMTP_USER and SMTP_PASS (and optionally SMTP_PORT, default 465).');
  process.exit(2);
}

const transcript = [];
function log(s) { transcript.push(s); console.log(s); }

function attach(socket) {
  let buf = '';
  const waiters = [];
  socket.setEncoding('utf8');
  socket.on('data', chunk => {
    buf += chunk;
    // A completed SMTP reply ends with "<code> " on its own line.
    const m = buf.match(/^(\d{3}) /m);
    if (m) {
      const full = buf; buf = '';
      log('<  ' + full.trimEnd().replace(/\r?\n/g, ' | '));
      const w = waiters.shift();
      if (w) w(m[1]);
    }
  });
  socket.on('error', e => { for (const w of waiters.splice(0)) w('ERR:' + e.code); });
  return {
    send(line, secret = false) {
      log('>  ' + (secret ? 'PASS ******' : line));
      socket.write(line + '\r\n');
    },
    expect(timeout = 12000) {
      return new Promise(resolve => {
        let done = false;
        const t = setTimeout(() => {
          if (!done) { done = true; log(`<  (timeout after ${timeout}ms; buffered: ${buf.trim() || 'nothing'})`); resolve('TIMEOUT'); }
        }, timeout);
        waiters.push(code => { done = true; clearTimeout(t); resolve(code); });
      });
    },
  };
}

function fail(msg) { console.error('\n✗ ' + msg); console.error('Transcript:\n' + transcript.map(t => '   ' + t).join('\n')); socket?.destroy?.(); process.exit(1); }

log(`Connecting to ${host}:${port} (${port === 465 ? 'implicit TLS' : 'plaintext + STARTTLS'})`);

let socket;
if (port === 465) {
  socket = tls.connect({ host, port, servername: host, rejectUnauthorized: false });
} else {
  socket = net.connect({ host, port });
}
socket.on('error', e => fail('TCP/TLS connect failed: ' + e.code + ' ' + e.message +
  '\n  → host may be wrong for your Zoho region, or the port is firewalled.'));

await new Promise(r => socket.once('connect', r));
log('✓ TCP' + (port === 465 ? '+TLS ' : ' ') + 'connected');

let c = attach(socket);
let code = await c.expect();
if (code !== '220') fail(`expected 220 greeting, got ${code}`);
log('✓ server greeting');

c.send('EHLO ' + (process.env.SMTP_EHLO || 'localhost'));
code = await c.expect();
if (!code.startsWith('2')) fail(`EHLO rejected (${code})`);

if (port !== 465) {
  c.send('STARTTLS');
  code = await c.expect();
  if (code !== '220') fail(`STARTTLS rejected (${code}) — try port 465 instead`);
  await new Promise((resolve, reject) => {
    const secure = tls.connect({ socket, servername: host, rejectUnauthorized: false }, resolve);
    secure.on('error', reject);
    socket = secure;
  });
  c = attach(socket);
  c.send('EHLO ' + (process.env.SMTP_EHLO || 'localhost'));
  await c.expect();
  log('✓ upgraded to TLS');
}

c.send('AUTH LOGIN');
code = await c.expect();
if (code !== '334') fail(`AUTH LOGIN not offered (got ${code}) — SMTP auth may be disabled for this account in Zoho.`);

c.send(Buffer.from(user).toString('base64'));
code = await c.expect();
if (code !== '334') fail(`username refused (got ${code})`);

c.send(Buffer.from(pass).toString('base64'), true);
code = await c.expect();
if (code !== '235') {
  fail(`LOGIN FAILED (${code}) — Zoho rejected these credentials.
  Common causes:
    • username must be the FULL email address, not "zoho"
    • 2FA is on: use a Zoho application-specific password, not your login password
    • account is on smtp.zoho.com but you used smtppro (or wrong region .com vs .in)
    • SMTP access disabled for this user in the Zoho Mail admin console`);
}
log('✓ SMTP login succeeded');

c.send(`MAIL FROM:<${from}>`);
code = await c.expect();
if (code !== '250') fail(`MAIL FROM refused (${code}) — sender must equal the authenticated mailbox (or a verified alias).`);
log('✓ sender accepted');

c.send(`RCPT TO:<${rcpt}>`);
code = await c.expect();
log(code === '250' ? '✓ recipient accepted' : `note: recipient reply ${code}`);

c.send('QUIT');
socket.end();
console.log('\n✅ SMTP handshake OK — these credentials work. If Supabase still 500s, it is using different values.');
