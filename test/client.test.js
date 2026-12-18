// The `porthop http` client as users run it: a child process with its own
// config, against a real server or a stand-in for an older or broken one.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { WebSocketServer, startServer, tempDir, waitFor } from './helpers.js';

const cliPath = fileURLToPath(new URL('../bin/porthop.js', import.meta.url));
const TOKEN = 'client-test-token';

// Starts `porthop http <args>` with a config pointing at 127.0.0.1:<port>.
function startClient(t, port, args, { token = TOKEN, env = {} } = {}) {
  const home = path.join(tempDir(t, 'porthop-client-home-'), 'home');
  fs.mkdirSync(path.join(home, '.config', 'porthop'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'porthop', 'config.json'), JSON.stringify({
    server: `127.0.0.1:${port}`,
    authtoken: token,
  }));
  const child = spawn(process.execPath, [cliPath, 'http', ...args, '--insecure'], {
    env: { ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: '1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  child.output = () => output;
  child.exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await child.exited;
    }
  });
  return child;
}

async function readyUrl(child) {
  await waitFor(() => /tunnel ready: (\S+)/.test(child.output()), `the tunnel URL in:\n${child.output()}`, 10_000);
  return /tunnel ready: (\S+)/.exec(child.output())[1];
}

// GET through the public listener with the tunnel's Host header.
function get(port, url, headers = {}) {
  return new Promise((resolve, reject) => {
    const { host, pathname, search } = new URL(url);
    const request = http.request({
      host: '127.0.0.1',
      port,
      path: `${pathname}${search}`,
      headers: { Host: host, ...headers },
      agent: false,
    }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body }));
    });
    request.setTimeout(10_000, () => request.destroy(new Error('request timed out')));
    request.once('error', reject);
    request.end();
  });
}

// An HTTP server answering with what it saw, on the given address.
async function echoApp(t, listen, createServer = http.createServer, options = {}) {
  const app = createServer(options, (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ url: req.url, host: req.headers.host, authorization: req.headers.authorization ?? null }));
  });
  await new Promise((resolve, reject) => {
    app.once('error', reject);
    app.listen(0, listen, resolve);
  });
  t.after(() => app.close());
  return app.address().port;
}

test('a local service listening only on IPv6 (::1) is reached through "localhost"', async (t) => {
  let appPort;
  try {
    appPort = await echoApp(t, '::1');
    await new Promise((resolve, reject) => {
      const probe = net.connect({ host: '::1', port: appPort }, () => {
        probe.destroy();
        resolve();
      });
      probe.once('error', reject);
    });
  } catch (error) {
    return t.skip(`no usable IPv6 loopback here (${error.code})`);
  }
  const { port } = await startServer(t, { tokens: { [TOKEN]: { name: 'client', subdomain: 'sixapp' } } });
  const client = startClient(t, port, [String(appPort), '--no-inspect']);
  const url = await readyUrl(client);
  const response = await get(port, `${url}/v6?ok=1`);
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.body).url, '/v6?ok=1');
  return undefined;
});

test('an https:// target with a self-signed certificate', async (t) => {
  const directory = tempDir(t, 'porthop-tls-');
  const made = spawnSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-keyout', path.join(directory, 'key.pem'), '-out', path.join(directory, 'cert.pem'),
  ], { stdio: 'ignore' });
  if (made.error || made.status !== 0) return t.skip('openssl is not available');
  const appPort = await echoApp(t, '127.0.0.1', https.createServer, {
    key: fs.readFileSync(path.join(directory, 'key.pem')),
    cert: fs.readFileSync(path.join(directory, 'cert.pem')),
  });
  const { port } = await startServer(t, { tokens: { [TOKEN]: { name: 'client', subdomain: 'tlsapp' } } });
  const client = startClient(t, port, [`https://localhost:${appPort}`, '--no-inspect', '--host-header', 'rewrite']);
  const url = await readyUrl(client);
  const response = await get(port, `${url}/secure`);
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.body), { url: '/secure', host: `localhost:${appPort}`, authorization: null });
  return undefined;
});

test('--basic-auth end to end, and the inspector shows what reached the app', async (t) => {
  const appPort = await echoApp(t, '127.0.0.1');
  const { port } = await startServer(t, { tokens: { [TOKEN]: { name: 'client', subdomain: 'lockedapp' } } });
  const client = startClient(t, port, [`127.0.0.1:${appPort}`], { env: { PORTHOP_BASIC_AUTH: 'ann:s3cret' } });
  const url = await readyUrl(client);
  await waitFor(() => /inspector ready: (\S+)/.test(client.output()), 'the inspector');
  const inspector = /inspector ready: (\S+)/.exec(client.output())[1];

  const anonymous = await get(port, `${url}/private`);
  assert.equal(anonymous.status, 401);
  assert.match(anonymous.headers['www-authenticate'], /^Basic /);
  const authorized = await get(port, `${url}/private`, {
    Authorization: `Basic ${Buffer.from('ann:s3cret').toString('base64')}`,
  });
  assert.equal(authorized.status, 200);
  assert.equal(JSON.parse(authorized.body).authorization, null, 'the tunnel password stays out of the app');

  const listed = await waitForJson(`${inspector}/api/requests`, (value) => value.requests.some((entry) => entry.status === 200));
  const entry = listed.requests.find((item) => item.path === '/private');
  assert.equal(entry.method, 'GET');
  const details = await waitForJson(`${inspector}/api/requests/${entry.id}`, (value) => value.response !== null);
  assert.equal(details.response.body.text.includes('"url":"/private"'), true);
  assert.equal(details.request.headers.some(([name]) => /^authorization$/i.test(name)), false);
});

test('the client refuses --basic-auth against a server that would ignore it', async (t) => {
  // A server before 1.1.0: registers the tunnel and advertises no features.
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  wss.on('connection', (ws) => {
    ws.on('message', () => ws.send(JSON.stringify({ type: 'registered', url: 'http://old.old.test', subdomain: 'old' })));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const ws of wss.clients) ws.terminate();
    server.close();
  });
  const client = startClient(t, server.address().port, ['3000', '--no-inspect', '--basic-auth', 'ann:s3cret']);
  const [code] = await client.exited;
  assert.equal(code, 1, client.output());
  assert.match(client.output(), /older than 1\.1\.0 and would ignore --basic-auth/);
  assert.doesNotMatch(client.output(), /tunnel ready/);
});

test('a refusal that retrying cannot fix ends the client', async (t) => {
  const { port } = await startServer(t, { tokens: { [TOKEN]: { name: 'client' } } });
  const client = startClient(t, port, ['3000', '--no-inspect', '--subdomain', 'www']);
  const [code] = await client.exited;
  assert.equal(code, 1, client.output());
  assert.match(client.output(), /refused the tunnel: subdomain "www" is reserved/);
});

test('the client reconnects when the server stops sending pings', async (t) => {
  // Registers every session but never pings, like a connection that died
  // while the laptop slept.
  let sessions = 0;
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  wss.on('connection', (ws, req) => {
    if (!req.url.startsWith('/_control')) return;
    sessions += 1;
    ws.on('message', () => ws.send(JSON.stringify({
      type: 'registered',
      url: 'http://quiet.quiet.test',
      subdomain: 'quiet',
      features: ['basic-auth', 'takeover', 'error-codes'],
    })));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const ws of wss.clients) ws.terminate();
    server.close();
  });
  const client = startClient(t, server.address().port, ['3000', '--no-inspect'], {
    env: { PORTHOP_HEARTBEAT_TIMEOUT_MS: '600' },
  });
  await waitFor(() => sessions >= 2, `a second session; output:\n${client.output()}`, 8_000);
  assert.match(client.output(), /stopped answering/);
});

test('bad targets are refused before connecting', async (t) => {
  const client = startClient(t, 9, ['ftp://files.local']);
  const [code] = await client.exited;
  assert.equal(code, 1);
  assert.match(client.output(), /only http:\/\/ and https:\/\//);
});

async function waitForJson(url, accept, timeoutMs = 5_000) {
  let value;
  await waitFor(async () => {
    const response = await fetch(url);
    value = await response.json();
    return accept(value);
  }, url, timeoutMs);
  return value;
}

test('porthop <port> is short for porthop http <port>, and --ttl closes the tunnel on time', async (t) => {
  const appPort = await echoApp(t, '127.0.0.1');
  const { port, server } = await startServer(t, { tokens: { [TOKEN]: { name: 'client', subdomain: 'shortapp' } } });
  const home = path.join(tempDir(t, 'porthop-short-'), 'home');
  fs.mkdirSync(path.join(home, '.config', 'porthop'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'porthop', 'config.json'), JSON.stringify({ server: `127.0.0.1:${port}`, authtoken: TOKEN }));
  const started = Date.now();
  const child = spawn(process.execPath, [cliPath, String(appPort), '--no-inspect', '--insecure', '--ttl', '10s'], {
    env: { ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const exited = once(child, 'exit');
  t.after(() => child.kill());
  await waitFor(() => /tunnel ready: (\S+)/.test(output), `the tunnel URL in:\n${output}`, 10_000);
  assert.match(output, /closes {6}at \d\d:\d\d \(--ttl 10s\)/);
  const response = await get(port, `${/tunnel ready: (\S+)/.exec(output)[1]}/short`);
  assert.equal(response.status, 200);

  const [code] = await exited;
  assert.equal(code, 0, output);
  assert.match(output, /time limit of --ttl 10s reached/);
  assert.ok(Date.now() - started >= 9_500, 'not before its time');
  await waitFor(() => !server.registry.has('shortapp'), 'the tunnel to be gone');
});

test('the client refuses --allow-ip against a server that would ignore it', async (t) => {
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  wss.on('connection', (ws) => {
    ws.on('message', () => ws.send(JSON.stringify({ type: 'registered', url: 'http://old.old.test', subdomain: 'old', features: ['basic-auth'] })));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const ws of wss.clients) ws.terminate();
    server.close();
  });
  const client = startClient(t, server.address().port, ['3000', '--no-inspect', '--allow-ip', '203.0.113.0/24']);
  const [code] = await client.exited;
  assert.equal(code, 1, client.output());
  assert.match(client.output(), /older than 1\.2\.0 and would ignore --allow-ip/);
});

test('porthop serve shares a folder through the tunnel', async (t) => {
  const folder = tempDir(t, 'porthop-share-');
  fs.writeFileSync(path.join(folder, 'hello.txt'), 'shared file');
  fs.writeFileSync(path.join(folder, '.env'), 'SECRET=1');
  const { port } = await startServer(t, { tokens: { [TOKEN]: { name: 'client', subdomain: 'shared' } } });
  const home = path.join(tempDir(t, 'porthop-serve-home-'), 'home');
  fs.mkdirSync(path.join(home, '.config', 'porthop'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'porthop', 'config.json'), JSON.stringify({ server: `127.0.0.1:${port}`, authtoken: TOKEN }));
  const child = spawn(process.execPath, [cliPath, 'serve', folder, '--no-inspect', '--insecure'], {
    env: { ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  t.after(() => child.kill());
  await waitFor(() => /tunnel ready: (\S+)/.test(output), `the tunnel URL in:\n${output}`, 10_000);
  const url = /tunnel ready: (\S+)/.exec(output)[1];
  assert.match(output, /→ folder /);
  assert.equal((await get(port, `${url}/hello.txt`)).body, 'shared file');
  assert.equal((await get(port, `${url}/.env`)).status, 404);
});

test('--ttl 30d does not overflow setTimeout and close immediately', async (t) => {
  const appPort = await echoApp(t, '127.0.0.1');
  const { port } = await startServer(t, { tokens: { [TOKEN]: { name: 'client', subdomain: 'longttl' } } });
  const client = startClient(t, port, [String(appPort), '--no-inspect', '--ttl', '30d']);
  const url = await readyUrl(client);
  const response = await get(port, `${url}/ok`);
  assert.equal(response.status, 200);
  assert.doesNotMatch(client.output(), /TimeoutOverflowWarning|time limit of --ttl/);
});
