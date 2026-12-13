// CI only: drives an installed server end to end. Configures the client with
// `porthop authtoken <key> --server <domain>`, opens a tunnel to a local app
// and talks to it over HTTPS through Nginx: a GET, a large POST and a
// WebSocket echo.
//
// Usage: node .github/e2e/tunnel.mjs <key> <domain> [expected public URL]
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { spawn, spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const { WebSocket, WebSocketServer } = require('ws');

const [key, domain, expectedUrl] = process.argv.slice(2);
assert.match(key ?? '', /^[0-9a-f]{64}$/, 'usage: tunnel.mjs <key> <domain> [expected URL]');
const cli = path.resolve('bin/porthop.js');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'porthop-e2e-home-'));
const env = { ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: '1' };

const setup = spawnSync(process.execPath, [cli, 'authtoken', key, '--server', domain], { env, encoding: 'utf8' });
assert.equal(setup.status, 0, setup.stderr);

const local = http.createServer((req, res) => {
  if (req.method === 'POST') {
    const hash = crypto.createHash('sha256');
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      hash.update(chunk);
    });
    req.on('end', () => res.end(`${size} ${hash.digest('hex')}`));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(`hello from ${req.url}`);
});
new WebSocketServer({ server: local, path: '/ws' }).on('connection', (ws) => {
  ws.on('message', (message) => ws.send(`echo: ${message}`));
});
await new Promise((resolve) => local.listen(0, '127.0.0.1', resolve));
const child = spawn(process.execPath, [cli, 'http', String(local.address().port), '--no-inspect'], {
  env,
  stdio: ['ignore', 'pipe', 'pipe'],
});

// Every tunnel hostname resolves to this machine, where Nginx listens.
const toNginx = (hostname, options, callback) => (options?.all
  ? callback(null, [{ address: '127.0.0.1', family: 4 }])
  : callback(null, '127.0.0.1', 4));

function request(publicUrl, { method = 'GET', path: requestPath = '/', body } = {}) {
  const { hostname } = new URL(publicUrl);
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: hostname,
      lookup: toNginx,
      port: 443,
      method,
      path: requestPath,
      headers: body ? { 'Content-Type': 'application/octet-stream', 'Content-Length': body.length } : {},
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: text }));
    });
    req.setTimeout(15_000, () => req.destroy(new Error(`${method} ${requestPath} timed out`)));
    req.once('error', reject);
    req.end(body);
  });
}

try {
  const publicUrl = await new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error(`no public URL in 20s:\n${output}`)), 20_000);
    const onData = (chunk) => {
      output += chunk;
      const match = output.match(/https:\/\/[a-z0-9-]+\.[a-z0-9.-]+/);
      if (match) {
        clearTimeout(timer);
        resolve(match[0]);
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('exit', (code) => reject(new Error(`client exited with ${code}:\n${output}`)));
  });
  if (expectedUrl) assert.equal(publicUrl, expectedUrl);

  const get = await request(publicUrl, { path: '/e2e?check=1' });
  assert.equal(get.status, 200);
  assert.equal(get.body, 'hello from /e2e?check=1');

  const upload = crypto.randomBytes(3 * 1024 * 1024 + 7);
  const posted = await request(publicUrl, { method: 'POST', path: '/upload', body: upload });
  assert.equal(posted.status, 200);
  assert.equal(posted.body, `${upload.length} ${crypto.createHash('sha256').update(upload).digest('hex')}`);

  const ws = new WebSocket(`${publicUrl.replace('https://', 'wss://')}/ws`, { lookup: toNginx });
  await once(ws, 'open');
  ws.send('ping');
  const [message] = await once(ws, 'message');
  assert.equal(message.toString(), 'echo: ping');
  ws.close();

  console.log(`ok: ${publicUrl} served a GET, a ${upload.length}-byte POST and a WebSocket over HTTPS`);
} finally {
  child.kill();
  local.close();
}
