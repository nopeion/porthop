import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BodyFramer,
  basicAuthMatches,
  buildForwardHead,
  hashSecret,
  inspectRequestHead,
  parseTarget,
  targetHostHeader,
  targetLabel,
  parseAllowList,
  parseDuration,
  rewriteHostHeader,
  tokensMatch,
  validateBasicAuth,
  visitorAddress,
} from '../src/util.js';

const head = (text) => Buffer.from(text, 'latin1');

test('inspectRequestHead reads method, host and how the body is framed', () => {
  const get = inspectRequestHead(head('GET /a?b=1 HTTP/1.1\r\nHost: app.example.test\r\nAccept: */*\r\n\r\nrest'));
  assert.equal(get.ok, true);
  assert.equal(get.method, 'GET');
  assert.equal(get.target, '/a?b=1');
  assert.equal(get.host, 'app.example.test');
  assert.equal(get.bodyMode, 'none');
  assert.equal(get.upgrade, false);
  assert.equal(get.headLength, get.requestLine.length + '\r\nHost: app.example.test\r\nAccept: */*\r\n\r\n'.length);

  const post = inspectRequestHead(head('POST / HTTP/1.1\r\nHost: a\r\nContent-Length: 12\r\n\r\n'));
  assert.deepEqual([post.bodyMode, post.contentLength], ['length', 12]);
  const chunked = inspectRequestHead(head('POST / HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: gzip, chunked\r\n\r\n'));
  assert.equal(chunked.bodyMode, 'chunked');
  const empty = inspectRequestHead(head('POST / HTTP/1.0\r\nHost: a\r\nContent-Length: 0\r\n\r\n'));
  assert.deepEqual([empty.bodyMode, empty.version], ['none', '1.0']);

  const upgrade = inspectRequestHead(head('GET /ws HTTP/1.1\r\nHost: a\r\nConnection: keep-alive, Upgrade\r\nUpgrade: websocket\r\n\r\n'));
  assert.equal(upgrade.upgrade, true);
  assert.equal(inspectRequestHead(head('CONNECT a:443 HTTP/1.1\r\nHost: a\r\n\r\n')).upgrade, true);
  assert.equal(inspectRequestHead(head('GET / HTTP/1.1\r\nHost: a\r\n')), null, 'an incomplete head is not judged yet');
});

test('inspectRequestHead refuses heads a proxy could read two ways', () => {
  const refused = {
    'two Host headers': 'GET / HTTP/1.1\r\nHost: a\r\nHost: b\r\n\r\n',
    'no Host header': 'GET / HTTP/1.1\r\nAccept: */*\r\n\r\n',
    'Content-Length and Transfer-Encoding': 'POST / HTTP/1.1\r\nHost: a\r\nContent-Length: 5\r\nTransfer-Encoding: chunked\r\n\r\n',
    'conflicting Content-Length values': 'POST / HTTP/1.1\r\nHost: a\r\nContent-Length: 5\r\nContent-Length: 6\r\n\r\n',
    'a non-numeric Content-Length': 'POST / HTTP/1.1\r\nHost: a\r\nContent-Length: 5x\r\n\r\n',
    'Transfer-Encoding not ending in chunked': 'POST / HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked, gzip\r\n\r\n',
    'a bare LF': 'GET / HTTP/1.1\nHost: a\r\nX: y\r\n\r\n',
    'a folded header line': 'GET / HTTP/1.1\r\nHost: a\r\nX-Long: one\r\n two\r\n\r\n',
    'a space before the colon': 'GET / HTTP/1.1\r\nHost : a\r\n\r\n',
    'HTTP/2 prior knowledge': 'PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n',
  };
  for (const [label, text] of Object.entries(refused)) {
    assert.equal(inspectRequestHead(head(text))?.ok, false, label);
  }
  const same = inspectRequestHead(head('POST / HTTP/1.1\r\nHost: a\r\nContent-Length: 5\r\nContent-Length: 5\r\n\r\n'));
  assert.equal(same.ok, true, 'repeated identical Content-Length values are one length');
});

test('the forwarded head asks the local service to close after one response', () => {
  const info = inspectRequestHead(head('GET / HTTP/1.1\r\nHost: a.test\r\nConnection: keep-alive\r\nKeep-Alive: timeout=5\r\nCookie: x=1\r\nAuthorization: Basic Zm9vOmJhcg==\r\n\r\n'));
  assert.equal(
    buildForwardHead(info).toString('latin1'),
    'GET / HTTP/1.1\r\nHost: a.test\r\nCookie: x=1\r\nAuthorization: Basic Zm9vOmJhcg==\r\nConnection: close\r\n\r\n',
  );
  assert.doesNotMatch(buildForwardHead(info, { stripAuthorization: true }).toString('latin1'), /Authorization/);

  const upgrade = 'GET /ws HTTP/1.1\r\nHost: a.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n';
  assert.equal(buildForwardHead(inspectRequestHead(head(upgrade))).toString('latin1'), upgrade, 'upgrades pass unchanged');
});

test('BodyFramer finds the end of Content-Length and chunked bodies', () => {
  const fixed = new BodyFramer('length', 5);
  assert.equal(fixed.consume(Buffer.from('abc')), 3);
  assert.equal(fixed.consume(Buffer.from('defGET /next')), 2);
  assert.equal(fixed.done, true);

  const body = '4;name=value\r\nWiki\r\n5\r\npedia\r\nE\r\n in\r\n\r\nchunks.\r\n0\r\nExpires: never\r\n\r\n';
  const next = 'GET /next HTTP/1.1\r\n\r\n';
  // Byte by byte: a chunk boundary can fall anywhere.
  const framer = new BodyFramer('chunked');
  const data = [];
  let consumed = 0;
  for (const byte of Buffer.from(body + next)) {
    consumed += framer.consume(Buffer.from([byte]), (part) => data.push(part));
    if (framer.done) break;
  }
  assert.equal(framer.error, null);
  assert.equal(consumed, Buffer.byteLength(body));
  assert.equal(Buffer.concat(data).toString(), 'Wikipedia in\r\n\r\nchunks.');

  const whole = new BodyFramer('chunked');
  assert.equal(whole.consume(Buffer.from(body + next)), Buffer.byteLength(body));

  for (const bad of ['Z\r\n', '5\r\nhelloX', '5\nhello\r\n', `${'f'.repeat(14)}\r\n`]) {
    const framer2 = new BodyFramer('chunked');
    framer2.consume(Buffer.from(bad));
    assert.equal(framer2.error, 'malformed chunked body', JSON.stringify(bad));
    assert.equal(framer2.done, true);
  }
});

test('parseTarget accepts ports, host:port and http(s) URLs', () => {
  assert.deepEqual(parseTarget('3000'), { host: 'localhost', port: 3000, tls: false });
  assert.deepEqual(parseTarget('192.168.1.20:8080'), { host: '192.168.1.20', port: 8080, tls: false });
  assert.deepEqual(parseTarget('[::1]:5173'), { host: '::1', port: 5173, tls: false });
  assert.deepEqual(parseTarget('https://dev.local'), { host: 'dev.local', port: 443, tls: true });
  assert.deepEqual(parseTarget('http://Box.LAN:81/'), { host: 'box.lan', port: 81, tls: false });
  assert.throws(() => parseTarget('70000'), /between 1 and 65535/);
  assert.throws(() => parseTarget('ftp://files.local'), /only http/);
  assert.throws(() => parseTarget('http://localhost:3000/app'), /without a path/);
  assert.throws(() => parseTarget('http://user:pw@localhost:3000'), /without a path/);

  assert.equal(targetLabel(parseTarget('3000')), 'localhost:3000');
  assert.equal(targetLabel(parseTarget('https://[::1]:8443')), 'https://[::1]:8443');
  assert.equal(targetHostHeader(parseTarget('3000')), 'localhost:3000');
  assert.equal(targetHostHeader(parseTarget('https://dev.local')), 'dev.local');
});

test('basic auth credentials are validated and compared by hash', () => {
  assert.equal(validateBasicAuth('ann:s3cret'), null);
  assert.equal(validateBasicAuth('ann:pa:ss'), null, 'the password may contain colons');
  for (const bad of ['nocolon', ':pw', 'ann:', 'a\nb:c', 'x'.repeat(300)]) {
    assert.notEqual(validateBasicAuth(bad), null, JSON.stringify(bad));
  }
  const hash = hashSecret('ann:s3cret');
  const header = (value) => `Basic ${Buffer.from(value).toString('base64')}`;
  assert.equal(basicAuthMatches(header('ann:s3cret'), hash), true);
  assert.equal(basicAuthMatches(header('ann:wrong'), hash), false);
  assert.equal(basicAuthMatches(`bearer ${Buffer.from('ann:s3cret').toString('base64')}`, hash), false);
  assert.equal(basicAuthMatches(undefined, hash), false);
});

test('tokensMatch compares a presented value with a stored secret exactly', () => {
  assert.equal(tokensMatch('s3cret-value', 's3cret-value'), true);
  assert.equal(tokensMatch('s3cret-valuE', 's3cret-value'), false);
  assert.equal(tokensMatch('s3cret', 's3cret-value'), false);
  assert.equal(tokensMatch('s3cret-value-and-more', 's3cret-value'), false);
  assert.equal(tokensMatch('ünïcode', 'ünïcode'), true);
  assert.equal(tokensMatch('', ''), false);
  assert.equal(tokensMatch(undefined, 'x'), false);
});

test('visitorAddress trusts only the proxy on loopback, and its last X-Forwarded-For entry', () => {
  const headers = (map) => (name) => map[name];
  assert.equal(visitorAddress('203.0.113.5', headers({ 'x-forwarded-for': '1.1.1.1' })), '203.0.113.5', 'a direct visitor cannot claim another address');
  assert.equal(visitorAddress('127.0.0.1', headers({ 'x-forwarded-for': '6.6.6.6, 198.51.100.4' })), '198.51.100.4');
  assert.equal(visitorAddress('::ffff:127.0.0.1', headers({ 'x-real-ip': '198.51.100.9' })), '198.51.100.9');
  assert.equal(visitorAddress('::1', headers({ 'x-forwarded-for': 'garbage' })), '::1');
});

test('parseAllowList accepts addresses and ranges, and nothing else', () => {
  const list = parseAllowList('203.0.113.7, 10.0.0.0/8,2001:db8::/32');
  assert.deepEqual(list.entries, ['203.0.113.7', '10.0.0.0/8', '2001:db8::/32']);
  assert.equal(list.allows('203.0.113.7'), true);
  assert.equal(list.allows('::ffff:10.20.30.40'), true);
  assert.equal(list.allows('2001:db8:1::1'), true);
  assert.equal(list.allows('203.0.113.8'), false);
  for (const bad of ['', 'example.com', '10.0.0.0/33', '1.2.3.4/8/1', '1.2.3']) {
    assert.throws(() => parseAllowList(bad), /--allow-ip/, JSON.stringify(bad));
  }
});

test('parseDuration reads 90s, 30m, 2h, 1h30m and 1d', () => {
  assert.equal(parseDuration('90s'), 90_000);
  assert.equal(parseDuration('30m'), 1_800_000);
  assert.equal(parseDuration('1h30m'), 5_400_000);
  assert.equal(parseDuration('1d'), 86_400_000);
  assert.throws(() => parseDuration('5s'), /between 10s and 30d/);
  assert.throws(() => parseDuration('2 hours'), /not a duration/);
});

test('rewriteHostHeader rewrites only the request head and leaves body bytes intact', () => {
  const body = Buffer.from([0x00, 0xff, 0x0a, ...Buffer.from('host: untouched.example\r\n')]);
  const raw = Buffer.concat([Buffer.from('POST /x HTTP/1.1\r\nHost: pub.example\r\nContent-Length: 28\r\n\r\n', 'latin1'), body]);
  const rewritten = rewriteHostHeader(raw, 'localhost:3000');
  const sep = rewritten.indexOf('\r\n\r\n');
  assert.equal(rewritten.subarray(0, sep).toString('latin1'), 'POST /x HTTP/1.1\r\nhost: localhost:3000\r\nContent-Length: 28');
  assert.deepEqual(rewritten.subarray(sep + 4), body);
});
