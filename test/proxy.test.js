// The server's public side, driven with raw visitor sockets and a stand-in
// client, so each test can see exactly which bytes enter the tunnel.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { once } from 'node:events';
import { test } from 'node:test';
import { openDataSocket, register, sleep, startServer, visitor, waitFor } from './helpers.js';

const TOKEN = 'proxy-test-token';
const OTHER = 'proxy-other-token';
const keys = {
  [TOKEN]: { name: 'proxy', subdomain: 'framing' },
  [OTHER]: { name: 'other', subdomain: 'neighbour' },
};

async function tunnel(t, options = {}) {
  const ctx = await startServer(t, { tokens: keys, ...options });
  const control = await register(ctx.port, TOKEN);
  assert.equal(control.reply.type, 'registered');
  t.after(() => control.ws.terminate());
  return { ...ctx, control };
}

const response = (body) => Buffer.from(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);

test('a connection carries one request into the tunnel; a pipelined second one never enters it', async (t) => {
  const { port } = await tunnel(t);
  const data = await openDataSocket(port, TOKEN, 'framing');
  const v = visitor(port);
  v.write(
    'GET /first HTTP/1.1\r\nHost: framing.proxy.test\r\nConnection: keep-alive\r\n\r\n'
    + 'GET /stolen HTTP/1.1\r\nHost: neighbour.proxy.test\r\nCookie: secret=1\r\n\r\n',
  );
  const expected = 'GET /first HTTP/1.1\r\nHost: framing.proxy.test\r\nConnection: close\r\n\r\n';
  await waitFor(() => data.received().length >= expected.length, 'the first request');
  await sleep(100);
  assert.equal(data.received().toString('latin1'), expected);

  data.send(response('first'));
  data.close();
  const answer = (await v.ended).toString('latin1');
  assert.match(answer, /^HTTP\/1\.1 200 OK/);
  assert.ok(answer.endsWith('first'));
  assert.doesNotMatch(data.received().toString('latin1'), /stolen/);
});

test('a chunked body is forwarded through its last chunk and trailers, and no further', async (t) => {
  const { port } = await tunnel(t);
  const data = await openDataSocket(port, TOKEN, 'framing');
  const v = visitor(port);
  const head = 'POST /upload HTTP/1.1\r\nHost: framing.proxy.test\r\nTransfer-Encoding: chunked\r\n\r\n';
  const body = '4;ext=1\r\nWiki\r\n5\r\npedia\r\n0\r\nX-Checksum: abc\r\n\r\n';
  v.write(head);
  await sleep(30);
  v.write(body.slice(0, 9));
  await sleep(30);
  v.write(`${body.slice(9)}GET /smuggled HTTP/1.1\r\nHost: framing.proxy.test\r\n\r\n`);
  const expected = head.replace('\r\n\r\n', '\r\nConnection: close\r\n\r\n') + body;
  await waitFor(() => data.received().length >= expected.length, 'the chunked body');
  await sleep(100);
  assert.equal(data.received().toString('latin1'), expected);
  data.send(response('ok'));
  data.close();
  await v.ended;
});

test('body bytes sent while the visitor waits for a free tunnel socket are not lost', async (t) => {
  const { port } = await tunnel(t);
  const v = visitor(port);
  v.write('POST /slow HTTP/1.1\r\nHost: framing.proxy.test\r\nContent-Length: 10\r\n\r\n');
  await sleep(150);
  v.write('01234');
  await sleep(150);
  v.write('56789');
  await sleep(150);
  // Only now does a pool socket arrive; the server hands it to the waiter.
  const data = await openDataSocket(port, TOKEN, 'framing');
  await waitFor(() => data.received().toString('latin1').endsWith('0123456789'), 'the whole body');
  data.send(response('stored'));
  data.close();
  assert.ok((await v.ended).toString('latin1').endsWith('stored'));
});

test('bytes after an upgrade request wait for 101, and are dropped when the upgrade is refused', async (t) => {
  const { port } = await tunnel(t);
  const upgradeHead = 'GET /ws HTTP/1.1\r\nHost: framing.proxy.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n';

  const accepted = await openDataSocket(port, TOKEN, 'framing');
  const v = visitor(port);
  v.write(`${upgradeHead}EARLY`);
  await waitFor(() => accepted.received().length >= upgradeHead.length, 'the upgrade head');
  await sleep(100);
  assert.equal(accepted.received().toString('latin1'), upgradeHead, 'held until the local service answers');
  accepted.send(Buffer.from('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'));
  await waitFor(() => accepted.received().toString('latin1').endsWith('EARLY'), 'the held bytes');
  v.write('MORE');
  await waitFor(() => accepted.received().toString('latin1').endsWith('EARLYMORE'), 'later frames');
  await waitFor(() => v.received().toString('latin1').startsWith('HTTP/1.1 101'), 'the 101 at the visitor');
  v.destroy();

  const refused = await openDataSocket(port, TOKEN, 'framing');
  const v2 = visitor(port);
  v2.write(`${upgradeHead}EARLY`);
  await waitFor(() => refused.received().length >= upgradeHead.length, 'the second upgrade head');
  refused.send(Buffer.from('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'));
  await sleep(100);
  v2.write('GET /next HTTP/1.1\r\nHost: framing.proxy.test\r\n\r\n');
  await sleep(100);
  assert.equal(refused.received().toString('latin1'), upgradeHead);
  refused.close();
  assert.match((await v2.ended).toString('latin1'), /^HTTP\/1\.1 404/);
});

test('ambiguous request heads are refused before they reach a tunnel', async (t) => {
  const { port } = await tunnel(t);
  for (const raw of [
    'GET / HTTP/1.1\r\nHost: framing.proxy.test\r\nHost: neighbour.proxy.test\r\n\r\n',
    'POST / HTTP/1.1\r\nHost: framing.proxy.test\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n',
  ]) {
    const v = visitor(port);
    v.write(raw);
    assert.match((await v.ended).toString('latin1'), /^HTTP\/1\.1 400 /);
  }
});

test('--basic-auth: visitors without the password get 401 and the header never reaches the app', async (t) => {
  const ctx = await startServer(t, { tokens: keys });
  const bad = await register(ctx.port, OTHER, { basicAuth: 'no-colon-here' });
  assert.deepEqual([bad.reply.type, bad.reply.code, bad.reply.retry], ['error', 'invalid_basic_auth', false]);

  const control = await register(ctx.port, TOKEN, { basicAuth: 'ann:s3cret' });
  t.after(() => control.ws.terminate());
  assert.equal(control.reply.type, 'registered');
  assert.ok(control.reply.features.includes('basic-auth'));

  const ask = (authorization) => {
    const v = visitor(ctx.port);
    v.write(`GET /private HTTP/1.1\r\nHost: framing.proxy.test\r\n${authorization ? `Authorization: ${authorization}\r\n` : ''}\r\n`);
    return v;
  };
  const anonymous = (await ask().ended).toString('latin1');
  assert.match(anonymous, /^HTTP\/1\.1 401 /);
  assert.match(anonymous, /WWW-Authenticate: Basic realm="porthop"/);
  const wrong = (await ask(`Basic ${Buffer.from('ann:guess').toString('base64')}`).ended).toString('latin1');
  assert.match(wrong, /^HTTP\/1\.1 401 /);

  const data = await openDataSocket(ctx.port, TOKEN, 'framing');
  const v = ask(`Basic ${Buffer.from('ann:s3cret').toString('base64')}`);
  await waitFor(() => data.received().includes('\r\n\r\n'), 'the authorized request');
  assert.equal(data.received().toString('latin1'), 'GET /private HTTP/1.1\r\nHost: framing.proxy.test\r\nConnection: close\r\n\r\n');
  data.send(response('hello ann'));
  data.close();
  assert.ok((await v.ended).toString('latin1').endsWith('hello ann'));
});

test('a new session of the same key takes over from one that stopped answering', async (t) => {
  const { port } = await startServer(t, { tokens: keys });
  // autoPong off: this session looks alive to TCP but never answers a ping.
  const stale = await register(port, TOKEN, {}, { autoPong: false });
  assert.equal(stale.reply.type, 'registered');
  const staleClosed = once(stale.ws, 'close');

  const started = Date.now();
  const fresh = await register(port, TOKEN);
  t.after(() => fresh.ws.terminate());
  assert.equal(fresh.reply.type, 'registered', JSON.stringify(fresh.reply));
  assert.equal(fresh.reply.subdomain, 'framing');
  assert.ok(Date.now() - started < 5_000);
  await staleClosed;

  // A session that does answer keeps its name, and the newcomer is told
  // not to retry.
  const duplicate = await register(port, TOKEN);
  assert.deepEqual(
    [duplicate.reply.type, duplicate.reply.code, duplicate.reply.retry],
    ['error', 'in_use_by_key', false],
  );
  assert.equal(fresh.ws.readyState, fresh.ws.OPEN);

  // Another key never takes over.
  const other = await register(port, OTHER, { subdomain: 'framing' });
  assert.equal(other.reply.type, 'error');
});

test('idle tunnel sockets that miss a ping are dropped and replaced', async (t) => {
  const { port, server } = await startServer(t, { tokens: keys, pingIntervalMs: 100 });
  const control = await register(port, TOKEN);
  t.after(() => control.ws.terminate());
  await openDataSocket(port, TOKEN, 'framing', { autoPong: false });
  await waitFor(() => server.registry.get('framing')?.idle.length === 1, 'the pooled socket');
  await waitFor(() => server.registry.get('framing')?.idle.length === 0, 'the dead socket to be dropped');
  await waitFor(() => control.messages.some((message) => message.type === 'need_more'), 'a request for a replacement');
  assert.equal(server.registry.has('framing'), true, 'the tunnel itself stays up');
});

test('error replies say whether retrying can help', async (t) => {
  const { port, tokensPath } = await startServer(t, { tokens: keys });
  const reserved = await register(port, OTHER, { subdomain: 'framing' });
  assert.deepEqual([reserved.reply.code, reserved.reply.retry], ['reserved', false]);
  const invalid = await register(port, TOKEN, { subdomain: 'No_Way' });
  assert.deepEqual([invalid.reply.code, invalid.reply.retry], ['invalid_subdomain', false]);

  // A name held by another key's live tunnel may free up later.
  fs.writeFileSync(tokensPath, JSON.stringify({
    schema_version: 1,
    tokens: { ...keys, 'third-token': { name: 'third' } },
  }));
  const holder = await register(port, 'third-token', { subdomain: 'shared-name' });
  t.after(() => holder.ws.terminate());
  assert.equal(holder.reply.type, 'registered', 'an unknown key is looked up in the changed file at once');
  const busy = await register(port, OTHER, { subdomain: 'shared-name' });
  assert.deepEqual([busy.reply.code, busy.reply.retry], ['in_use', true]);
});

test('--allow-ip admits listed visitors only, judged by the address the local proxy reports', async (t) => {
  const ctx = await startServer(t, { tokens: keys });
  const bad = await register(ctx.port, OTHER, { allowIps: ['not-an-ip'] });
  assert.deepEqual([bad.reply.code, bad.reply.retry], ['invalid_allow_ip', false]);

  const control = await register(ctx.port, TOKEN, { allowIps: ['198.51.100.0/24'] });
  t.after(() => control.ws.terminate());
  assert.equal(control.reply.type, 'registered');
  assert.ok(control.reply.features.includes('allow-ip'));

  const ask = (forwardedFor) => {
    const v = visitor(ctx.port);
    v.write(`GET /x HTTP/1.1\r\nHost: framing.proxy.test\r\nX-Forwarded-For: ${forwardedFor}\r\n\r\n`);
    return v;
  };
  const denied = (await ask('203.0.113.9').ended).toString('latin1');
  assert.match(denied, /^HTTP\/1\.1 403 /);
  assert.match(denied, /Access restricted/);
  // Only the last entry counts: a visitor cannot prepend an allowed address.
  assert.match((await ask('198.51.100.7, 203.0.113.9').ended).toString('latin1'), /^HTTP\/1\.1 403 /);

  const data = await openDataSocket(ctx.port, TOKEN, 'framing');
  const v = ask('203.0.113.9, 198.51.100.7');
  await waitFor(() => data.received().includes('\r\n\r\n'), 'the allowed request');
  data.send(response('welcome'));
  data.close();
  assert.ok((await v.ended).toString('latin1').endsWith('welcome'));
});

test('the bare domain shows a landing page, and unknown addresses get readable 404 pages', async (t) => {
  const { port } = await tunnel(t);
  const page = async (host, path = '/') => {
    const v = visitor(port);
    v.write(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
    return (await v.ended).toString('utf8');
  };
  const landing = await page('proxy.test');
  assert.match(landing, /^HTTP\/1\.1 200 /);
  assert.match(landing, /Public HTTPS addresses/);
  assert.doesNotMatch(landing, /porthop server v/, 'no version or commit on the home page');
  assert.match(await page('proxy.test', '/nothing-here'), /^HTTP\/1\.1 404 [\s\S]*Page not found/);
  assert.match(await page('proxy.test', '/_health'), /porthop server v/);

  const missing = await page('<b>x</b>.proxy.test', '/asdads');
  assert.match(missing, /^HTTP\/1\.1 404 [\s\S]*No tunnel here/);
  assert.match(missing, /&lt;b&gt;x&lt;\/b&gt;\.proxy\.test/, 'the host is escaped');
  assert.match(missing, /Content-Security-Policy: default-src 'none'/);
});

test('fragmented request heads across the header terminator are routed cleanly', async (t) => {
  const { port } = await tunnel(t);
  const data = await openDataSocket(port, TOKEN, 'framing');
  const v = visitor(port);
  for (const part of ['G', 'ET /split HTTP/1.1\r\nHost: fr', 'aming.proxy.test\r\n\r', '\n']) {
    v.write(part);
    await sleep(10);
  }
  await waitFor(() => data.received().includes('\r\n\r\n'), 'the reassembled request');
  assert.equal(
    data.received().toString('latin1'),
    'GET /split HTTP/1.1\r\nHost: framing.proxy.test\r\nConnection: close\r\n\r\n',
  );
  data.send(response('split-ok'));
  data.close();
  assert.ok((await v.ended).toString('latin1').endsWith('split-ok'));
});

test('a visitor that disconnects while waiting does not burn the next pooled data socket', async (t) => {
  const { port, server } = await tunnel(t);
  const abandoned = visitor(port);
  abandoned.write('GET /gone HTTP/1.1\r\nHost: framing.proxy.test\r\n\r\n');
  await waitFor(() => server.registry.get('framing')?.waiters.size === 1, 'visitor enters wait queue');
  abandoned.resetAndDestroy();
  await waitFor(() => server.registry.get('framing')?.waiters.size === 0, 'abandoned waiter is cleared');

  const data = await openDataSocket(port, TOKEN, 'framing');
  await waitFor(() => server.registry.get('framing')?.idle.length === 1, 'fresh socket stays in pool');
  const live = visitor(port);
  live.write('GET /live HTTP/1.1\r\nHost: framing.proxy.test\r\n\r\n');
  await waitFor(() => data.received().includes('/live'), 'live request uses the intact socket');
  data.send(response('alive'));
  data.close();
  assert.ok((await live.ended).toString('latin1').endsWith('alive'));
});
