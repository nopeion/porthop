import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { startStaticServer } from '../src/serve.js';
import { tempDir } from './helpers.js';

function get(port, pathname, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path: pathname, method, headers, agent: false }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body }));
    });
    request.once('error', reject);
    request.end();
  });
}

async function site(t) {
  const parent = tempDir(t, 'porthop-serve-');
  const root = path.join(parent, 'site');
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(root, 'app'), { recursive: true });
  fs.mkdirSync(path.join(root, '.git'));
  fs.writeFileSync(path.join(root, 'docs', 'guide.txt'), 'read me');
  fs.writeFileSync(path.join(root, 'app', 'index.html'), '<h1>app</h1>');
  fs.writeFileSync(path.join(root, 'style.css'), 'body{}');
  fs.writeFileSync(path.join(root, '.env'), 'SECRET=1');
  fs.writeFileSync(path.join(root, '.git', 'config'), '[core]');
  fs.writeFileSync(path.join(parent, 'outside.txt'), 'not yours');
  const server = await startStaticServer(root);
  t.after(() => server.close());
  return { server, root, parent };
}

test('serve shares files and folders with the right types', async (t) => {
  const { server } = await site(t);
  const listing = await get(server.port, '/');
  assert.equal(listing.status, 200);
  assert.match(listing.body, /href="docs\/"/);
  assert.match(listing.body, /href="style\.css"/);
  assert.doesNotMatch(listing.body, /\.env|\.git/, 'hidden files are not listed');

  const css = await get(server.port, '/style.css');
  assert.equal(css.headers['content-type'], 'text/css; charset=utf-8');
  assert.equal(css.body, 'body{}');
  assert.equal((await get(server.port, '/style.css', { headers: { 'If-Modified-Since': css.headers['last-modified'] } })).status, 304);
  const head = await get(server.port, '/style.css', { method: 'HEAD' });
  assert.deepEqual([head.status, head.body, head.headers['content-length']], [200, '', '6']);

  const app = await get(server.port, '/app');
  assert.deepEqual([app.status, app.headers.location], [301, '/app/']);
  assert.equal((await get(server.port, '/app/')).body, '<h1>app</h1>', 'a folder with index.html serves it');
  assert.equal((await get(server.port, '/docs/guide.txt')).body, 'read me');
  assert.equal((await get(server.port, '/style.css', { method: 'POST' })).status, 405);
});

test('serve never hands out hidden files or anything outside the folder', async (t) => {
  const { server, root, parent } = await site(t);
  for (const pathname of ['/.env', '/.git/config', '/%2e%2e/outside.txt', '/docs/%2e%2e/%2e%2e/outside.txt', '/..%5coutside.txt', '/C:%5cWindows']) {
    const response = await get(server.port, pathname);
    assert.equal(response.status, 404, pathname);
    assert.doesNotMatch(response.body, /SECRET|not yours|\[core\]/, pathname);
  }
  try {
    fs.symlinkSync(path.join(parent, 'outside.txt'), path.join(root, 'link.txt'));
  } catch {
    return t.skip('symbolic links are not available here');
  }
  assert.equal((await get(server.port, '/link.txt')).status, 404, 'a link out of the folder is not followed');
  const listing = await get(server.port, '/');
  assert.doesNotMatch(listing.body, /link\.txt/, 'a link out of the folder is not listed');
  return undefined;
});

test('serve explains a folder that does not exist', async () => {
  await assert.rejects(startStaticServer(path.join('no', 'such', 'folder')), /does not exist/);
});
