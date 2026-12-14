import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { test } from 'node:test';
import { Inspector, describeBody } from '../src/inspector.js';
import { waitFor } from './helpers.js';

async function started(t, options = {}) {
  const inspector = new Inspector({ port: 0, ...options });
  await new Promise((resolve, reject) => inspector.start((url, error) => (url ? resolve() : reject(error))));
  t.after(() => inspector.stop());
  return inspector;
}

function call(inspector, path, { method = 'GET', host = `127.0.0.1:${inspector.port}`, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port: inspector.port, path, method, headers: { Host: host, ...headers }, agent: false }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body }));
    });
    request.once('error', reject);
    request.end();
  });
}

const gzipJson = zlib.gzipSync(Buffer.from(JSON.stringify({ hello: 'world' })));
const chunk = (data) => Buffer.concat([Buffer.from(`${data.length.toString(16)}\r\n`), data, Buffer.from('\r\n')]);

test('captured bodies are un-chunked, decompressed and shown as text when they are text', () => {
  const chunked = Buffer.concat([chunk(gzipJson.subarray(0, 10)), chunk(gzipJson.subarray(10)), Buffer.from('0\r\n\r\n')]);
  const shown = describeBody({
    contentType: 'application/json; charset=utf-8',
    transferEncoding: 'chunked',
    contentEncoding: 'gzip',
    data: chunked,
    size: chunked.length,
    truncated: false,
  });
  assert.equal(shown.text, '{"hello":"world"}');

  const cut = describeBody({ contentEncoding: 'gzip', data: gzipJson.subarray(0, 10), size: 999, truncated: true });
  assert.equal(cut.text, null);
  assert.match(cut.note, /gzip-compressed, not captured in full/);

  const png = describeBody({ contentType: 'image/png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1]), size: 6, truncated: false });
  assert.deepEqual([png.text, png.note], [null, 'binary']);
  const untyped = describeBody({ data: Buffer.from('plain words'), size: 11, truncated: false });
  assert.equal(untyped.text, 'plain words');
});

test('the inspector lists exchanges, shows details and replays a request against the app', async (t) => {
  const seen = [];
  const app = http.createServer((req, res) => {
    let body = '';
    req.on('data', (part) => { body += part; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, body, connection: req.headers.connection });
      res.writeHead(201, { 'Content-Type': 'text/plain' });
      res.end(`stored ${body}`);
    });
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  const inspector = await started(t, { dial: () => net.connect(app.address().port, '127.0.0.1') });

  // What the client records for one tunnel connection.
  const exchange = inspector.record({ remote: '203.0.113.5' });
  exchange.request(Buffer.from('POST /items?x=1 HTTP/1.1\r\nHost: app.example.test\r\nContent-Type: application/json\r\nContent-Length: 9\r\nConnection: close\r\n\r\n'));
  exchange.request(Buffer.from('{"a":"b"}'));
  exchange.response(Buffer.from('HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 201 Created\r\nContent-Type: text/plain\r\nContent-Length: 2\r\n\r\nok'));
  exchange.end();

  const list = JSON.parse((await call(inspector, '/api/requests')).body).requests;
  assert.equal(list.length, 1);
  assert.deepEqual(
    { method: list[0].method, path: list[0].path, status: list[0].status, remote: list[0].remote },
    { method: 'POST', path: '/items?x=1', status: 201, remote: '203.0.113.5' },
  );
  const details = JSON.parse((await call(inspector, `/api/requests/${list[0].id}`)).body);
  assert.equal(details.request.body.text, '{"a":"b"}');
  assert.equal(details.response.line, 'HTTP/1.1 201 Created', 'the interim 100 Continue is skipped');
  assert.equal(details.response.body.text, 'ok');
  assert.equal(details.canReplay, true);

  const refused = await call(inspector, `/api/requests/${list[0].id}/replay`, { method: 'POST' });
  assert.equal(refused.status, 403, 'a replay needs the custom header a cross-site page cannot send');
  const replay = await call(inspector, `/api/requests/${list[0].id}/replay`, { method: 'POST', headers: { 'X-Porthop-Inspector': '1' } });
  assert.equal(replay.status, 201);
  const { id } = JSON.parse(replay.body);
  await waitFor(() => !inspector.find(id).summary().pending, 'the replay to finish');
  assert.deepEqual(seen, [{ method: 'POST', url: '/items?x=1', body: '{"a":"b"}', connection: 'close' }]);
  const replayed = inspector.find(id).details();
  assert.equal(replayed.replayOf, list[0].id);
  assert.equal(replayed.status, 201);
  assert.equal(replayed.response.body.text, 'stored {"a":"b"}');
});

test('the inspector answers only to loopback host names (no DNS rebinding)', async (t) => {
  const inspector = await started(t);
  assert.equal((await call(inspector, '/api/requests', { host: 'evil.example:80' })).status, 403);
  assert.equal((await call(inspector, '/', { host: `attacker.test:${inspector.port}` })).status, 403);
  const page = await call(inspector, '/', { host: `localhost:${inspector.port}` });
  assert.equal(page.status, 200);
  assert.match(page.headers['content-security-policy'], /script-src 'self'/);
  const script = await call(inspector, '/app.js');
  assert.doesNotThrow(() => new vm.Script(script.body), 'the page script parses');
});

test('a busy inspector port moves on to the next one', async (t) => {
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  t.after(() => blocker.close());
  const busy = blocker.address().port;
  const inspector = await started(t, { port: busy });
  assert.ok(inspector.port > busy && inspector.port <= busy + 9, `moved from ${busy} to ${inspector.port}`);
});

test('large or upgraded exchanges explain why they cannot be replayed', async (t) => {
  const inspector = await started(t, { bodyLimit: 8, dial: () => { throw new Error('not reached'); } });
  const big = inspector.record();
  big.request(Buffer.from('POST / HTTP/1.1\r\nHost: a\r\nContent-Length: 20\r\n\r\n01234567890123456789'));
  assert.match(big.details().replayProblem, /larger than/);
  assert.equal(big.details().request.body.truncated, true);
  const ws = inspector.record();
  ws.request(Buffer.from('GET /ws HTTP/1.1\r\nHost: a\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'));
  ws.response(Buffer.from('HTTP/1.1 101 Switching Protocols\r\n\r\n\x81\x02hi'));
  assert.equal(ws.summary().websocket, true);
  assert.match(ws.details().replayProblem, /WebSocket/);
  const answer = await call(inspector, `/api/requests/${big.id}/replay`, { method: 'POST', headers: { 'X-Porthop-Inspector': '1' } });
  assert.equal(answer.status, 409);
});

test('Copy as cURL rebuilds the request against the public address', async (t) => {
  const inspector = await started(t, { origin: () => 'https://app.example.test' });
  const exchange = inspector.record();
  exchange.request(Buffer.from([
    'PUT /items/7?x=1 HTTP/1.1',
    'Host: app.example.test',
    'Content-Type: application/json',
    "X-Note: it's",
    'Accept-Encoding: gzip, br',
    'X-Forwarded-For: 203.0.113.5',
    'Content-Length: 13',
    'Connection: close',
    '',
    '{"done":true}',
  ].join('\r\n')));
  const details = JSON.parse((await call(inspector, `/api/requests/${exchange.id}`)).body);
  assert.equal(details.curl.command, [
    "curl -X PUT 'https://app.example.test/items/7?x=1'",
    '--compressed',
    "-H 'Content-Type: application/json'",
    "-H 'X-Note: it'\\''s'",
    "--data-binary '{\"done\":true}'",
  ].join(' \\\n  '));
  assert.equal(details.curl.note, null);

  const upload = inspector.record();
  upload.request(Buffer.concat([
    Buffer.from('POST /upload HTTP/1.1\r\nHost: app.example.test\r\nContent-Type: image/png\r\nContent-Length: 4\r\n\r\n'),
    Buffer.from([0x89, 0x50, 0x4e, 0x47]),
  ]));
  assert.match(upload.details('https://app.example.test').curl.note, /binary body is left out/);
});
