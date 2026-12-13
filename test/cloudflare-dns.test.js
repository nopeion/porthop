import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { pointDomainAtServer } from '../src/cloudflare-dns.js';

// A small stand-in for the Cloudflare v4 API: zones and DNS records.
async function mockCloudflare(t, { zones = ['example.com'], records = [], token = 'good-token' } = {}) {
  const calls = [];
  let nextId = 1;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://mock');
      calls.push(`${req.method} ${url.pathname}${url.search}`);
      const reply = (status, payload) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.headers.authorization !== `Bearer ${token}`) {
        return reply(403, { success: false, errors: [{ code: 10000, message: 'Authentication error' }] });
      }
      if (req.method === 'GET' && url.pathname === '/zones') {
        const name = url.searchParams.get('name');
        const result = zones.includes(name) ? [{ id: `zone-${name}`, name }] : [];
        return reply(200, { success: true, result });
      }
      const match = /^\/zones\/([^/]+)\/dns_records(?:\/([^/]+))?$/.exec(url.pathname);
      if (!match) return reply(404, { success: false, errors: [{ message: 'not found' }] });
      if (req.method === 'GET') {
        const type = url.searchParams.get('type');
        const name = url.searchParams.get('name');
        return reply(200, { success: true, result: records.filter((r) => r.type === type && r.name === name) });
      }
      const input = JSON.parse(body);
      if (req.method === 'POST') {
        const record = { id: `rec-${nextId++}`, ...input };
        records.push(record);
        return reply(200, { success: true, result: record });
      }
      if (req.method === 'PUT') {
        const record = records.find((r) => r.id === match[2]);
        Object.assign(record, input);
        return reply(200, { success: true, result: record });
      }
      return reply(405, { success: false, errors: [{ message: 'method' }] });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { apiBase: `http://127.0.0.1:${server.address().port}`, calls, records };
}

test('creates grey-cloud A records for the domain and its wildcard in the parent zone', async (t) => {
  const api = await mockCloudflare(t);
  const result = await pointDomainAtServer({
    token: 'good-token',
    domain: 'tunnel.example.com',
    ip: '203.0.113.10',
    apiBase: api.apiBase,
  });
  assert.equal(result.zone, 'example.com');
  assert.deepEqual(api.records.map(({ name, content, proxied, type }) => ({ name, content, proxied, type })), [
    { name: 'tunnel.example.com', content: '203.0.113.10', proxied: false, type: 'A' },
    { name: '*.tunnel.example.com', content: '203.0.113.10', proxied: false, type: 'A' },
  ]);
  assert.ok(api.calls.includes('GET /zones?name=tunnel.example.com'));
  assert.ok(api.calls.includes('GET /zones/zone-example.com/dns_records?type=A&name=%2A.tunnel.example.com'));
});

test('updates records that point elsewhere or are proxied, and leaves correct ones alone', async (t) => {
  const api = await mockCloudflare(t, {
    records: [
      { id: 'old-1', type: 'A', name: 'tunnel.example.com', content: '198.51.100.7', proxied: false },
      { id: 'old-2', type: 'A', name: '*.tunnel.example.com', content: '203.0.113.10', proxied: true },
      { id: 'v6', type: 'AAAA', name: 'tunnel.example.com', content: '2001:db8::1', proxied: false },
    ],
  });
  const lines = [];
  await pointDomainAtServer({
    token: 'good-token',
    domain: 'tunnel.example.com',
    ip: '203.0.113.10',
    apiBase: api.apiBase,
    log: (line) => lines.push(line),
  });
  assert.equal(api.records.filter((r) => r.type === 'A').every((r) => r.content === '203.0.113.10' && r.proxied === false), true);
  assert.equal(api.calls.filter((call) => call.startsWith('POST')).length, 0);
  assert.ok(lines.some((line) => line.includes('AAAA')), 'warns about an AAAA record that may bypass the server');

  const again = await pointDomainAtServer({
    token: 'good-token',
    domain: 'tunnel.example.com',
    ip: '203.0.113.10',
    apiBase: api.apiBase,
  });
  assert.ok(again.changes.every((line) => !line.startsWith('created') && !line.startsWith('updated')));
});

test('explains a token without access and a domain outside the account', async (t) => {
  const api = await mockCloudflare(t);
  await assert.rejects(
    pointDomainAtServer({ token: 'wrong', domain: 'tunnel.example.com', ip: '203.0.113.10', apiBase: api.apiBase }),
    /Authentication error.*Zone:Read and DNS:Edit/,
  );
  await assert.rejects(
    pointDomainAtServer({ token: 'good-token', domain: 'tunnel.other.org', ip: '203.0.113.10', apiBase: api.apiBase }),
    /no Cloudflare zone found for tunnel\.other\.org/,
  );
  await assert.rejects(
    pointDomainAtServer({ token: 'good-token', domain: 'tunnel.example.com', ip: '999.1.1.1', apiBase: api.apiBase }),
    /not an IPv4 address/,
  );
});
