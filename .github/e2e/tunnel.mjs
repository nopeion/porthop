// CI only: drives an installed server end to end. Configures the client with
// `porthop authtoken <key> --server <domain>`, opens a tunnel to a local app
// and fetches it over HTTPS through Nginx.
//
// Usage: node .github/e2e/tunnel.mjs <key> <domain> [expected public URL]
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const [key, domain, expectedUrl] = process.argv.slice(2);
assert.match(key ?? '', /^[0-9a-f]{64}$/, 'usage: tunnel.mjs <key> <domain> [expected URL]');
const cli = path.resolve('bin/porthop.js');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'porthop-e2e-home-'));
const env = { ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: '1' };

const setup = spawnSync(process.execPath, [cli, 'authtoken', key, '--server', domain], { env, encoding: 'utf8' });
assert.equal(setup.status, 0, setup.stderr);

const local = http.createServer((req, res) => res.end(`hello from ${req.url}`));
await new Promise((resolve) => local.listen(0, '127.0.0.1', resolve));
const child = spawn(process.execPath, [cli, 'http', String(local.address().port), '--no-inspect'], {
  env,
  stdio: ['ignore', 'pipe', 'pipe'],
});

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

  const { hostname } = new URL(publicUrl);
  const response = await new Promise((resolve, reject) => {
    const request = https.get({
      host: '127.0.0.1',
      port: 443,
      servername: hostname,
      headers: { Host: hostname },
      path: '/e2e?check=1',
    }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    request.setTimeout(10_000, () => request.destroy(new Error('request timed out')));
    request.once('error', reject);
  });
  assert.equal(response.status, 200);
  assert.equal(response.body, 'hello from /e2e?check=1');
  console.log(`ok: ${publicUrl} served the local app over HTTPS`);
} finally {
  child.kill();
  local.close();
}
