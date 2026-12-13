import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { runServer } from '../src/server.js';

const require = createRequire(import.meta.url);
const { WebSocket } = require('ws');
const cliPath = fileURLToPath(new URL('../bin/porthop.js', import.meta.url));

function runCli(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      env: { ...process.env, NO_COLOR: '1', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('exit', (code) => resolve({ code, stdout, stderr }));
  });
}

function tempDir(t, prefix) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

async function freePort() {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function waitFor(predicate, label, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
}

// Opens a control channel the way the client does and returns the reply.
function register(port, token, subdomain) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/_control`, {
      headers: { Host: 'keys.test', Authorization: `Bearer ${token}` },
    });
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error('register timed out'));
    }, 5_000);
    ws.once('open', () => ws.send(JSON.stringify({ type: 'register', subdomain })));
    ws.once('message', (data) => {
      clearTimeout(timer);
      resolve({ ws, reply: JSON.parse(data.toString()) });
    });
    ws.once('unexpected-response', (request, response) => {
      clearTimeout(timer);
      response.resume();
      resolve({ ws, reply: { type: 'http', status: response.statusCode } });
    });
    ws.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

test('keys create, list and revoke manage the tokens file', async (t) => {
  const tokens = path.join(tempDir(t, 'porthop-keys-'), 'tokens.json');

  const restricted = await runCli(['keys', 'create', '--tokens', tokens, '--name', 'laptop', '--json']);
  assert.equal(restricted.code, 0, restricted.stderr);
  const laptop = JSON.parse(restricted.stdout);
  assert.match(laptop.token, /^[0-9a-f]{64}$/);
  assert.match(laptop.subdomain, /^[a-z0-9]{6}$/);
  assert.equal(laptop.anySubdomain, false);

  const owner = await runCli(['keys', 'create', '--name', 'owner', '--subdomain', 'Home-Lab', '--any-subdomain', '--json'], {
    PORTHOP_TOKENS: tokens,
    PORTHOP_DOMAIN: 'tunnel.example.com',
  });
  assert.equal(owner.code, 0, owner.stderr);
  const ownerKey = JSON.parse(owner.stdout);
  assert.equal(ownerKey.subdomain, 'home-lab');
  assert.equal(ownerKey.anySubdomain, true);
  assert.equal(ownerKey.url, 'https://home-lab.tunnel.example.com');

  const document = JSON.parse(fs.readFileSync(tokens, 'utf8'));
  assert.equal(document.schema_version, 1);
  assert.deepEqual(document.tokens[laptop.token].allowed_subdomains, [laptop.subdomain]);
  assert.equal(document.tokens[ownerKey.token].allowed_subdomains, undefined);

  const taken = await runCli(['keys', 'create', '--tokens', tokens, '--subdomain', 'home-lab']);
  assert.equal(taken.code, 1);
  assert.match(taken.stderr, /already reserved/);

  const listed = await runCli(['keys', 'list', '--tokens', tokens, '--json']);
  assert.equal(listed.code, 0, listed.stderr);
  const keys = JSON.parse(listed.stdout);
  assert.deepEqual(keys.map((key) => key.name).sort(), ['laptop', 'owner']);
  assert.equal(listed.stdout.includes(laptop.token), false, 'list must not print secrets');

  const revoked = await runCli(['keys', 'revoke', laptop.id.slice(0, 8), '--tokens', tokens]);
  assert.equal(revoked.code, 0, revoked.stderr);
  assert.match(revoked.stdout, /revoked .* \(laptop\)/);
  const after = JSON.parse(fs.readFileSync(tokens, 'utf8'));
  assert.equal(Object.hasOwn(after.tokens, laptop.token), false);
  assert.equal(Object.hasOwn(after.tokens, ownerKey.token), true);

  const missing = await runCli(['keys', 'revoke', 'nope', '--tokens', tokens]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /no key with id/);

  const noPath = await runCli(['keys', 'list'], { PORTHOP_TOKENS: '' });
  assert.equal(noPath.code, 1);
  assert.match(noPath.stderr, /needs --tokens/);
});

test('authtoken --server saves the key and the server in one step', async (t) => {
  const home = tempDir(t, 'porthop-home-');
  const result = await runCli(['authtoken', 'abc123', '--server', 'https://tunnel.example.com/'], {
    HOME: home,
    USERPROFILE: home,
  });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /server saved: tunnel\.example\.com/);
  assert.match(result.stdout, /ready: porthop http/);
  const config = JSON.parse(fs.readFileSync(path.join(home, '.config', 'porthop', 'config.json'), 'utf8'));
  assert.deepEqual(config, { authtoken: 'abc123', server: 'tunnel.example.com' });

  const bad = await runCli(['authtoken', 'abc123', '--server', 'not a host'], { HOME: home, USERPROFILE: home });
  assert.equal(bad.code, 1);
});

test('a running server picks up added keys and drops tunnels of revoked ones', async (t) => {
  const tokens = path.join(tempDir(t, 'porthop-watch-'), 'tokens.json');
  fs.writeFileSync(tokens, '{"schema_version":1,"tokens":{}}\n');
  const port = await freePort();
  const server = runServer({
    port,
    host: '127.0.0.1',
    domain: 'keys.test',
    scheme: 'http',
    'ask-port': 0,
    tokens,
    tokensWatchIntervalMs: 50,
  });
  t.after(() => server.stop());
  await waitFor(() => new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1', () => { socket.end(); resolve(true); });
    socket.once('error', () => resolve(false));
  }), 'server to listen');

  const created = await runCli(['keys', 'create', '--tokens', tokens, '--name', 'late', '--json']);
  assert.equal(created.code, 0, created.stderr);
  const key = JSON.parse(created.stdout);

  let session;
  await waitFor(async () => {
    const attempt = await register(port, key.token).catch(() => null);
    if (!attempt) return false;
    if (attempt.reply.type === 'registered') {
      session = attempt;
      return true;
    }
    attempt.ws.terminate();
    return false;
  }, 'the new key to be accepted without a restart');
  assert.equal(session.reply.subdomain, key.subdomain);
  assert.equal(server.registry.has(key.subdomain), true);

  const closed = once(session.ws, 'close');
  const revoked = await runCli(['keys', 'revoke', key.id, '--tokens', tokens]);
  assert.equal(revoked.code, 0, revoked.stderr);
  await waitFor(() => !server.registry.has(key.subdomain), 'the revoked key\'s tunnel to close');
  await closed;
});

test('a key added to the file works on its first attempt, without waiting for the watcher', async (t) => {
  const tokens = path.join(tempDir(t, 'porthop-instant-'), 'tokens.json');
  fs.writeFileSync(tokens, '{"schema_version":1,"tokens":{}}\n');
  const port = await freePort();
  const server = runServer({
    port,
    host: '127.0.0.1',
    domain: 'keys.test',
    scheme: 'http',
    'ask-port': 0,
    tokens,
    tokensWatchIntervalMs: 60_000, // the watcher alone would take a minute
  });
  t.after(() => server.stop());
  await waitFor(() => new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1', () => { socket.end(); resolve(true); });
    socket.once('error', () => resolve(false));
  }), 'server to listen');

  const created = await runCli(['keys', 'create', '--tokens', tokens, '--name', 'instant', '--json']);
  assert.equal(created.code, 0, created.stderr);
  const key = JSON.parse(created.stdout);
  const first = await register(port, key.token);
  assert.equal(first.reply.type, 'registered');
  assert.equal(first.reply.subdomain, key.subdomain);
  first.ws.close();
});

test('the client stops with a clear message when the server rejects its key', async (t) => {
  const directory = tempDir(t, 'porthop-rejected-');
  const tokens = path.join(directory, 'tokens.json');
  fs.writeFileSync(tokens, '{"schema_version":1,"tokens":{}}\n');
  const port = await freePort();
  const server = runServer({
    port,
    host: '127.0.0.1',
    domain: 'rejected.test',
    scheme: 'http',
    'ask-port': 0,
    tokens,
  });
  t.after(() => server.stop());

  const home = path.join(directory, 'home');
  fs.mkdirSync(path.join(home, '.config', 'porthop'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'porthop', 'config.json'), JSON.stringify({
    server: `127.0.0.1:${port}`,
    authtoken: 'not-a-key-the-server-knows',
  }));
  // Piped output, as under a service manager or in a log file.
  const child = spawn(process.execPath, [cliPath, 'http', '9', '--no-inspect', '--insecure'], {
    env: { ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => child.kill());
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 1, output);
  assert.match(output, /rejected this auth key \(HTTP 401\)/);
  assert.doesNotMatch(output, /reconnecting/);
});
