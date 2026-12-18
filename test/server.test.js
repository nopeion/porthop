import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { after, before, test } from 'node:test';
import { runServer } from '../src/server.js';
import { parsePort, parsePortOrZero } from '../src/util.js';
import { normalizeServerHost } from '../src/config.js';

const require = createRequire(import.meta.url);
const { WebSocket, WebSocketServer } = require('ws');
const token = 'stable-subdomain-test-token';
const largePayload = Buffer.alloc(1024 * 1024);
for (let i = 0; i < largePayload.length; i += 1) largePayload[i] = i % 251;
const hugePayload = Buffer.alloc(8 * 1024 * 1024);
for (let i = 0; i < hugePayload.length; i += 1) hugePayload[i] = (i * 7) % 253;
let server;
let port;
let tempDir;

before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'porthop-test-'));
  const tokensPath = path.join(tempDir, 'tokens.json');
  fs.writeFileSync(tokensPath, JSON.stringify({
    [token]: { name: 'test', subdomain: 'stableapp', allowed_subdomains: ['custom'] },
    'pool-refill-test-token': { name: 'pool-test', subdomain: 'pooltest' },
    'unrestricted-test-token': { name: 'unrestricted' },
    'panel-integration-token': { name: 'panel', subdomain: 'panelapp' },
  }));
  const probe = net.createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  server = runServer({
    port,
    host: '127.0.0.1',
    domain: 'porthop.test',
    scheme: 'http',
    'ask-port': 0,
    tokens: tokensPath,
    adminPassword: 'panel-test-password',
  });
});

after(() => {
  server?.stop();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

test('rejects unsupported host-header modes in the CLI', async () => {
  const cliPath = fileURLToPath(new URL('../bin/porthop.js', import.meta.url));
  const child = spawn(process.execPath, [cliPath, 'http', '3000', '--host-header', 'public'], {
    stdio: 'ignore',
  });
  const [code] = await once(child, 'exit');
  assert.equal(code, 1);
});

test('prints usage and exits 0 when run with no arguments', async () => {
  const cliPath = fileURLToPath(new URL('../bin/porthop.js', import.meta.url));
  const child = spawn(process.execPath, [cliPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0);
  assert.match(stdout, /Usage/);
  assert.equal(stderr, '');
});

test('stores client config with private permissions on Unix', async (t) => {
  if (process.platform === 'win32') return t.skip('Windows permissions use ACLs');
  const home = path.join(tempDir, 'config-home');
  const cliPath = fileURLToPath(new URL('../bin/porthop.js', import.meta.url));
  const child = spawn(process.execPath, [cliPath, 'config', 'set-server', 'tunnel.example.com'], {
    env: { ...process.env, HOME: home, USERPROFILE: home },
    stdio: 'ignore',
  });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0);
  assert.equal(fs.statSync(path.join(home, '.config', 'porthop')).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(home, '.config', 'porthop', 'config.json')).mode & 0o777, 0o600);
});

test('validates ports and configured server hosts strictly', () => {
  assert.equal(parsePort('7435'), 7435);
  assert.equal(parsePortOrZero('0'), 0);
  assert.throws(() => parsePort('7435junk'), /integer/);
  assert.throws(() => parsePortOrZero('8080.5'), /integer/);
  assert.equal(normalizeServerHost('https://tunnel.example.com/path'), 'tunnel.example.com');
  assert.equal(normalizeServerHost('localhost:8080'), 'localhost:8080');
  assert.throws(() => normalizeServerHost('localhost:bad'), /hostname/);
  assert.throws(() => normalizeServerHost('user@localhost'), /hostname/);
});

test('routes the owner panel only on the bare server host', async () => {
  const page = await requestTunnelAsset(port, '/_admin', 'porthop.test');
  assert.equal(page.status, 200);
  assert.match(page.body.toString(), /<h1>Sign in<\/h1>/);
  const api = await requestTunnelAsset(port, '/_admin/api/keys', 'porthop.test');
  assert.equal(api.status, 401);
  const wildcard = await requestTunnelAsset(port, '/_admin', 'other.porthop.test');
  assert.equal(wildcard.status, 404);
});

test('rotating a panel key invalidates its active tunnel and preserves its URL', async () => {
  const connect = (authToken) => new Promise((resolve, reject) => {
    const control = new WebSocket(`ws://127.0.0.1:${port}/_control`, {
      headers: { Authorization: `Bearer ${authToken}` },
    });
    control.once('error', reject);
    control.once('open', () => control.send(JSON.stringify({ type: 'register' })));
    control.once('message', (raw) => resolve({ control, message: JSON.parse(raw.toString()) }));
  });
  const initial = await connect('panel-integration-token');
  assert.equal(initial.message.subdomain, 'panelapp');
  await waitFor(() => server.registry.has('panelapp'));
  const oldControlClosed = once(initial.control, 'close');

  const login = await requestTunnelAsset(port, '/_admin/api/login', 'porthop.test', {
    method: 'POST',
    body: JSON.stringify({ password: 'panel-test-password' }),
    headers: { Origin: 'http://porthop.test', 'Content-Type': 'application/json' },
  });
  assert.equal(login.status, 200);
  const cookie = login.headers['set-cookie'][0].split(';')[0];
  const { csrfToken } = JSON.parse(login.body.toString());
  const listed = await requestTunnelAsset(port, '/_admin/api/keys', 'porthop.test', {
    headers: { Cookie: cookie },
  });
  const key = JSON.parse(listed.body.toString()).keys.find((item) => item.subdomain === 'panelapp');
  assert.ok(key);

  const rotated = await requestTunnelAsset(port, `/_admin/api/keys/${key.id}/rotate`, 'porthop.test', {
    method: 'POST',
    body: '{}',
    headers: { Cookie: cookie, Origin: 'http://porthop.test', 'Content-Type': 'application/json', 'X-Porthop-CSRF': csrfToken },
  });
  assert.equal(rotated.status, 200);
  const rotatedKey = JSON.parse(rotated.body.toString());
  assert.equal(rotatedKey.key.url, 'http://panelapp.porthop.test');
  await oldControlClosed;
  await waitFor(() => !server.registry.has('panelapp'));

  const replacement = await connect(rotatedKey.token);
  assert.equal(replacement.message.subdomain, 'panelapp');
  replacement.control.close();
  await once(replacement.control, 'close');
  await waitFor(() => !server.registry.has('panelapp'));
});

test('auth token owns its stable subdomain across fresh registrations', async () => {
  const connectAndRegister = (authToken = token, subdomain) => new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/_control`, {
      headers: { Authorization: `Bearer ${authToken}` },
    });
    ws.once('error', reject);
    ws.once('open', () => ws.send(JSON.stringify({ type: 'register', subdomain })));
    ws.once('message', (raw) => {
      const message = JSON.parse(raw.toString());
      ws.close();
      if (message.type !== 'registered') {
        reject(new Error(message.message ?? 'registration failed'));
        return;
      }
      resolve(message);
    });
  });

  const first = await connectAndRegister();
  await waitFor(() => !server.registry.has('stableapp'));
  const second = await connectAndRegister();
  await waitFor(() => !server.registry.has('stableapp'));
  await assert.rejects(connectAndRegister('unrestricted-test-token', 'stableapp'), /reserved for another key/);

  assert.equal(first.subdomain, 'stableapp');
  assert.equal(second.subdomain, 'stableapp');
  assert.equal(first.url, 'http://stableapp.porthop.test');
  assert.equal(second.url, first.url);
});

test('rejects oversized request headers and keeps HEAD error responses bodyless', async () => {
  const head = await rawRequest(port, 'HEAD /missing HTTP/1.1\r\nHost: missing.porthop.test\r\n\r\n');
  const headSplit = head.indexOf('\r\n\r\n');
  assert.match(head.subarray(0, headSplit).toString(), /^HTTP\/1\.1 404 /);
  assert.equal(head.subarray(headSplit + 4).length, 0);

  const oversized = `GET / HTTP/1.1\r\nHost: missing.porthop.test\r\nX-Pad: ${'x'.repeat(33 * 1024)}\r\n\r\n`;
  const result = await rawRequest(port, oversized);
  assert.match(result.toString('latin1'), /^HTTP\/1\.1 431 /);
});

test('client replenishes the data socket pool under repeated asset requests', async () => {
  const local = http.createServer((req, res) => {
    if (req.method === 'POST') {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        res.writeHead(200, { 'Content-Length': body.length });
        res.end(body);
      });
      return;
    }
    if (req.url === '/huge') {
      // Ends right after the body (the request asked for Connection: close),
      // so the data socket closes while a slow visitor is still reading.
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': hugePayload.length,
      });
      res.end(hugePayload);
      return;
    }
    if (req.url === '/large') {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': largePayload.length,
      });
      res.end(largePayload);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(req.url);
  });
  const localWss = new WebSocketServer({ noServer: true });
  local.on('upgrade', (req, socket, head) => {
    localWss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('message', (message) => ws.send(message));
    });
  });
  local.listen(0, '127.0.0.1');
  await once(local, 'listening');
  const localPort = local.address().port;
  const directUpload = await requestTunnelAsset(localPort, '/echo', 'localhost', {
    method: 'POST',
    body: largePayload,
  });
  assert.equal(directUpload.status, 200);
  assert.deepEqual(directUpload.body, largePayload);
  const home = path.join(tempDir, 'client-home');
  const configDir = path.join(home, '.config', 'porthop');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({
    server: `127.0.0.1:${port}`,
    authtoken: 'pool-refill-test-token',
  }));
  const cliPath = fileURLToPath(new URL('../bin/porthop.js', import.meta.url));
  const child = spawn(process.execPath, [cliPath, 'http', String(localPort), '--no-inspect', '--insecure'], {
    env: { ...process.env, HOME: home, USERPROFILE: home },
    stdio: 'ignore',
  });

  try {
    await waitFor(() => server.registry.get('pooltest')?.idle.length === 8);
    const queryToken = new WebSocket(
      `ws://127.0.0.1:${port}/_data?tunnel=pooltest&token=pool-refill-test-token`,
    );
    const queryStatus = await within('query-token rejection', new Promise((resolve, reject) => {
      queryToken.once('unexpected-response', (request, response) => {
        response.resume();
        resolve(response.statusCode);
      });
      queryToken.once('open', () => {
        queryToken.close();
        resolve(101);
      });
      queryToken.once('error', reject);
    }));
    assert.equal(queryStatus, 403);

    for (let i = 0; i < 24; i += 1) {
      const response = await requestTunnelAsset(port, `/asset-${i}`, 'pooltest.porthop.test');
      assert.equal(response.status, 200);
      assert.equal(response.body.toString(), `/asset-${i}`);
    }

    const concurrent = await Promise.all(Array.from({ length: 16 }, (_, i) =>
      requestTunnelAsset(port, `/parallel-${i}`, 'pooltest.porthop.test'),
    ));
    for (let i = 0; i < concurrent.length; i += 1) {
      assert.equal(concurrent[i].status, 200);
      assert.equal(concurrent[i].body.toString(), `/parallel-${i}`);
    }

    // The response tail must survive the data socket closing while the
    // visitor still holds back the stream.
    const huge = await requestTunnelAsset(port, '/huge', 'pooltest.porthop.test', { throttleMs: 2 });
    assert.equal(huge.status, 200);
    assert.equal(huge.body.length, hugePayload.length);
    assert.equal(huge.body.equals(hugePayload), true);

    const large = await requestTunnelAsset(port, '/large', 'pooltest.porthop.test', { slowReadMs: 500 });
    assert.equal(large.status, 200);
    assert.deepEqual(large.body, largePayload);

    const uploaded = await requestTunnelAsset(port, '/echo', 'pooltest.porthop.test', {
      method: 'POST',
      body: largePayload,
    });
    assert.equal(uploaded.status, 200);
    assert.deepEqual(uploaded.body, largePayload);

    const ws = new WebSocket(`ws://127.0.0.1:${port}/echo`, {
      headers: { Host: 'pooltest.porthop.test' },
    });
    await within('tunnel websocket open', once(ws, 'open'));
    const echoedMessage = once(ws, 'message');
    ws.send('tunnel-websocket-ok');
    const [message] = await within('tunnel websocket echo', echoedMessage);
    assert.equal(message.toString(), 'tunnel-websocket-ok');
    ws.close();
    await within('tunnel websocket close', once(ws, 'close'));

    await waitFor(() => server.registry.get('pooltest')?.idle.length === 8);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await within('client exit', exited);
    }
    await within('local server close', new Promise((resolve) => local.close(resolve)));
  }
});

// Turns a silent hang into a failure that names the step.
function within(label, promise, ms = 15_000) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms: ${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function waitFor(predicate, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for tunnel data sockets');
}

function rawRequest(serverPort, requestBytes) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(serverPort, '127.0.0.1');
    const chunks = [];
    socket.setTimeout(5000, () => socket.destroy(new Error('raw request timed out')));
    socket.once('connect', () => socket.write(requestBytes));
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.once('end', () => resolve(Buffer.concat(chunks)));
    socket.once('error', reject);
  });
}

function requestTunnelAsset(serverPort, pathname, host, options = {}) {
  return new Promise((resolve, reject) => {
    const body = options.body;
    const request = http.request({
      hostname: '127.0.0.1',
      port: serverPort,
      path: pathname,
      method: options.method ?? 'GET',
      headers: {
        Host: host,
        ...options.headers,
        ...(body ? { 'Content-Length': body.length } : {}),
      },
      agent: false,
    }, (response) => {
      const chunks = [];
      let received = 0;
      if (options.slowReadMs) {
        response.pause();
        setTimeout(() => response.resume(), options.slowReadMs);
      }
      if (options.throttleMs) {
        response.on('data', () => {
          response.pause();
          setTimeout(() => response.resume(), options.throttleMs);
        });
      }
      response.on('data', (chunk) => {
        chunks.push(chunk);
        received += chunk.length;
      });
      response.on('end', () => resolve({
        status: response.statusCode,
        headers: response.headers,
        body: Buffer.concat(chunks),
      }));
      // A body cut short (for example by the idle timeout below) ends with
      // 'close' and no 'end'; report it instead of waiting forever.
      response.on('close', () => {
        if (!response.complete) {
          const expected = response.headers['content-length'] ?? '?';
          reject(new Error(`${options.method ?? 'GET'} ${pathname} via ${host}: body stopped after ${received} of ${expected} bytes`));
        }
      });
    });
    request.setTimeout(10_000, () => request.destroy(new Error('tunnel request timed out')));
    request.once('error', reject);
    request.end(body);
  });
}
