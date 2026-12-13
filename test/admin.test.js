import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { once } from 'node:events';
import { test } from 'node:test';
import { AdminPanel } from '../src/admin.js';
import { TokenStore } from '../src/token-store.js';

const ownerToken = 'legacy-owner-token';

test('token store migrates legacy keys and preserves stable ownership through rotation', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'porthop-store-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, 'tokens.json');
  fs.writeFileSync(filePath, JSON.stringify({
    [ownerToken]: { name: 'owner', subdomain: 'ownerapp' },
  }));

  const store = new TokenStore(filePath);
  const legacyId = store.list()[0].id;
  assert.equal(store.find(ownerToken).subdomain, 'ownerapp');

  const created = store.create({ name: 'Build laptop', subdomain: 'buildapp' });
  assert.equal(store.find(created.token).id, created.id);
  assert.equal(store.isReservedForOtherToken('different-token', 'buildapp'), true);
  const migrated = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.equal(migrated.schema_version, 1);
  assert.equal(migrated.tokens[ownerToken].id, legacyId);
  if (process.platform !== 'win32') assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
  const restarted = new TokenStore(filePath);
  assert.equal(restarted.find(created.token).subdomain, 'buildapp');

  const rotated = store.rotate(created.id);
  assert.equal(rotated.subdomain, 'buildapp');
  assert.equal(store.find(created.token), null);
  assert.equal(store.find(rotated.token).id, created.id);

  assert.equal(store.revoke(created.id), rotated.token);
  assert.equal(store.find(rotated.token), null);
  assert.equal(store.isReservedForOtherToken('different-token', 'buildapp'), false);
});

test('admin panel protects key management and reveals new secrets once', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'porthop-panel-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new TokenStore(path.join(directory, 'tokens.json'));
  const registry = new Map();
  const revoked = [];
  const panel = new AdminPanel({
    password: 'panel-test-password',
    domain: 'panel.test',
    scheme: 'https',
    store,
    registry,
    onTokenRevoked: (token) => revoked.push(token),
  });
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://panel.test').pathname;
    void panel.handle(req, res, pathname).catch(() => {
      if (!res.headersSent) panel.sendJson(res, 500, { error: 'internal error' });
      else res.destroy();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = 'https://panel.test';

  const unauthenticated = await request(port, 'GET', '/_admin/api/keys', { Host: 'panel.test' });
  assert.equal(unauthenticated.status, 401);
  const badOrigin = await request(port, 'POST', '/_admin/api/login', {
    Host: 'panel.test',
    Origin: 'http://attacker.test',
    'Content-Type': 'application/json',
  }, JSON.stringify({ password: 'panel-test-password' }));
  assert.equal(badOrigin.status, 403);

  const login = await request(port, 'POST', '/_admin/api/login', {
    Host: 'panel.test',
    Origin: origin,
    'Content-Type': 'application/json',
  }, JSON.stringify({ password: 'panel-test-password' }));
  assert.equal(login.status, 200);
  assert.match(login.headers['set-cookie'][0], /HttpOnly/);
  assert.match(login.headers['set-cookie'][0], /SameSite=Strict/);
  assert.match(login.headers['set-cookie'][0], /Secure/);
  const cookie = login.headers['set-cookie'][0].split(';')[0];
  const { csrfToken } = JSON.parse(login.body);

  const keysBeforeCsrf = await request(port, 'GET', '/_admin/api/keys', { Host: 'panel.test', Cookie: cookie });
  assert.equal(keysBeforeCsrf.status, 200);
  const missingCsrf = await request(port, 'POST', '/_admin/api/keys', {
    Host: 'panel.test', Cookie: cookie, Origin: origin, 'Content-Type': 'application/json',
  }, JSON.stringify({ name: 'Test', subdomain: 'testapp' }));
  assert.equal(missingCsrf.status, 403);

  const created = await request(port, 'POST', '/_admin/api/keys', {
    Host: 'panel.test', Cookie: cookie, Origin: origin, 'Content-Type': 'application/json', 'X-Porthop-CSRF': csrfToken,
  }, JSON.stringify({ name: 'Test key', subdomain: 'testapp' }));
  assert.equal(created.status, 201);
  const createResult = JSON.parse(created.body);
  assert.equal(createResult.key.url, 'https://testapp.panel.test');
  assert.match(createResult.token, /^[a-f0-9]{64}$/);
  const duplicate = await request(port, 'POST', '/_admin/api/keys', {
    Host: 'panel.test', Cookie: cookie, Origin: origin, 'Content-Type': 'application/json', 'X-Porthop-CSRF': csrfToken,
  }, JSON.stringify({ name: 'Duplicate', subdomain: 'testapp' }));
  assert.equal(duplicate.status, 409);

  const listed = await request(port, 'GET', '/_admin/api/keys', { Host: 'panel.test', Cookie: cookie });
  assert.equal(listed.status, 200);
  const listedKeys = JSON.parse(listed.body).keys;
  assert.equal(listedKeys.length, 1);
  assert.equal(listedKeys[0].subdomain, 'testapp');
  assert.equal(Object.hasOwn(listedKeys[0], 'token'), false);

  const rotated = await request(port, 'POST', `/_admin/api/keys/${createResult.key.id}/rotate`, {
    Host: 'panel.test', Cookie: cookie, Origin: origin, 'Content-Type': 'application/json', 'X-Porthop-CSRF': csrfToken,
  }, '{}');
  assert.equal(rotated.status, 200);
  const rotatedResult = JSON.parse(rotated.body);
  assert.equal(rotatedResult.key.url, createResult.key.url);
  assert.notEqual(rotatedResult.token, createResult.token);
  assert.deepEqual(revoked, [createResult.token]);

  const deleted = await request(port, 'DELETE', `/_admin/api/keys/${createResult.key.id}`, {
    Host: 'panel.test', Cookie: cookie, Origin: origin, 'X-Porthop-CSRF': csrfToken,
  });
  assert.equal(deleted.status, 200);
  assert.equal(store.list().length, 0);
  assert.deepEqual(revoked, [createResult.token, rotatedResult.token]);
});

function request(port, method, pathname, headers = {}, body = '') {
  return new Promise((resolve, reject) => {
    const request = http.request({
      hostname: '127.0.0.1',
      port,
      method,
      path: pathname,
      headers: { ...headers, ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}) },
      agent: false,
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode,
        headers: response.headers,
        body: Buffer.concat(chunks).toString(),
      }));
    });
    request.once('error', reject);
    request.end(body);
  });
}

test('admin login limits count each client address, as reported by the local proxy', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'porthop-panel-limit-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new TokenStore(path.join(directory, 'tokens.json'));
  const registry = new Map();
  const panel = new AdminPanel({
    password: 'right-password',
    domain: 'panel.test',
    scheme: 'https',
    store,
    registry,
    onTokenRevoked: () => {},
  });
  const server = http.createServer((req, res) => {
    void panel.handle(req, res, new URL(req.url, 'http://panel.test').pathname);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const login = (password, realIp) => request(port, 'POST', '/_admin/api/login', {
    Host: 'panel.test',
    Origin: 'https://panel.test',
    'Content-Type': 'application/json',
    'X-Real-IP': realIp,
  }, JSON.stringify({ password }));

  for (let i = 0; i < 10; i += 1) assert.equal((await login('guess', '198.51.100.9')).status, 401);
  assert.equal((await login('right-password', '198.51.100.9')).status, 429, 'the guessing address is blocked');
  const owner = await login('right-password', '203.0.113.20');
  assert.equal(owner.status, 200, 'the owner, behind the same proxy, still gets in');

  const cookie = owner.headers['set-cookie'][0].split(';')[0];
  const { csrfToken } = JSON.parse(owner.body);
  const created = await request(port, 'POST', '/_admin/api/keys', {
    Host: 'panel.test', Cookie: cookie, Origin: 'https://panel.test', 'Content-Type': 'application/json', 'X-Porthop-CSRF': csrfToken,
  }, JSON.stringify({ name: 'Wide key', subdomain: 'wideapp', anySubdomain: true }));
  assert.equal(created.status, 201);
  const { key, token } = JSON.parse(created.body);
  assert.equal(key.anySubdomain, true);
  assert.equal(store.find(token).allowed_subdomains, undefined);

  // Live tunnels show up under their key.
  registry.set('extra-name', { subdomain: 'extra-name', token, createdAt: Date.now(), basicAuthHash: Buffer.alloc(32), dead: false });
  const listed = JSON.parse((await request(port, 'GET', '/_admin/api/keys', { Host: 'panel.test', Cookie: cookie })).body).keys;
  const wide = listed.find((item) => item.id === key.id);
  assert.equal(wide.active, true);
  assert.equal(wide.anySubdomain, true);
  assert.deepEqual(wide.tunnels.map(({ url, basicAuth }) => ({ url, basicAuth })), [{ url: 'https://extra-name.panel.test', basicAuth: true }]);

  const script = await request(port, 'GET', '/_admin/app.js', { Host: 'panel.test' });
  assert.doesNotThrow(() => new vm.Script(script.body), 'the panel script parses');
});
