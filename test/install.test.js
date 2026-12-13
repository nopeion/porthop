import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runServer } from '../src/server.js';

test('installer writes the revision systemd will pass to the health check', () => {
  const script = fs.readFileSync(new URL('../deploy/install.sh', import.meta.url), 'utf8');
  assert.match(script, /printf 'PORTHOP_REVISION=%s\\n' "\$1" >"\$APP_ROOT\/\.revision\.env\.next"/);
  assert.match(script, /mv -f "\$APP_ROOT\/\.revision\.env\.next" "\$APP_ROOT\/\.revision\.env"/);
  assert.match(script, /EnvironmentFile=-\$APP_ROOT\/\.revision\.env/);
  const healthCheck = script.slice(script.indexOf('start_and_check() {'));
  assert.match(healthCheck, /grep -Fq "\$REVISION"/);
});

test('the version the server reports matches package.json', async () => {
  const { VERSION } = await import('../src/util.js');
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(VERSION, pkg.version);
});

test('installer only runs once bash has read all of it (safe under curl | bash)', () => {
  const script = fs.readFileSync(new URL('../deploy/install.sh', import.meta.url), 'utf8');
  const lines = script.trimEnd().split('\n');
  assert.equal(lines.at(-1), 'main "$@"');
  const body = lines.slice(0, -1).join('\n');
  assert.doesNotMatch(body, /^[a-z_]+ "\$@"$/m, 'no top-level command may run before main');
});

test('health endpoint reports PORTHOP_REVISION so the installer grep can match', async (t) => {
  const revision = 'b211503abcdef0123456789';
  const previous = process.env.PORTHOP_REVISION;
  process.env.PORTHOP_REVISION = revision;
  t.after(() => {
    if (previous === undefined) delete process.env.PORTHOP_REVISION;
    else process.env.PORTHOP_REVISION = previous;
  });

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'porthop-health-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const tokens = path.join(directory, 'tokens.json');
  fs.writeFileSync(tokens, '{"schema_version":1,"tokens":{}}\n');

  const probe = net.createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  const server = runServer({
    port,
    host: '127.0.0.1',
    domain: 'porthop.test',
    scheme: 'http',
    'ask-port': 0,
    tokens,
  });
  t.after(() => server.stop());
  await waitForPort(port);

  const body = await new Promise((resolve, reject) => {
    const request = http.request({
      hostname: '127.0.0.1',
      port,
      path: '/_health',
      headers: { Host: 'porthop.test' },
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve(Buffer.concat(chunks).toString()));
    });
    request.once('error', reject);
    request.end();
  });
  assert.equal(body.includes(revision), true);
  assert.equal(body.includes(' dev'), false);
});

function waitForPort(port) {
  const deadline = Date.now() + 2000;
  return new Promise((resolve, reject) => {
    const tryConnect = () => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.end();
        resolve();
      });
      socket.once('error', () => {
        if (Date.now() > deadline) reject(new Error('server did not listen'));
        else setTimeout(tryConnect, 20);
      });
    };
    tryConnect();
  });
}
