// Shared by the newer test files: a server per test, a stand-in client that
// drives the control and data sockets directly, and raw visitor sockets.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { runServer } from '../src/server.js';

const require = createRequire(import.meta.url);
export const { WebSocket, WebSocketServer } = require('ws');

export function tempDir(t, prefix = 'porthop-') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

export async function freePort() {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitFor(predicate, label, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(20);
  }
  throw new Error(`timed out waiting for ${label}`);
}

// A server on a free port with the given keys ({ token: { name, ... } }).
export async function startServer(t, { tokens = {}, domain = 'proxy.test', ...options } = {}) {
  const directory = tempDir(t, 'porthop-server-');
  const tokensPath = path.join(directory, 'tokens.json');
  fs.writeFileSync(tokensPath, JSON.stringify({ schema_version: 1, tokens }));
  const port = await freePort();
  const server = runServer({
    port,
    host: '127.0.0.1',
    domain,
    scheme: 'http',
    'ask-port': 0,
    tokens: tokensPath,
    ...options,
  });
  t.after(() => server.stop());
  await waitFor(() => new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.end();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  }), 'the server to listen');
  return { port, server, tokensPath, domain };
}

// Opens /_control like the client and sends a register message. Resolves
// with the socket, the server's first reply, and every control message seen.
export function register(port, token, fields = {}, wsOptions = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/_control`, {
      headers: { Authorization: `Bearer ${token}` },
      ...wsOptions,
    });
    const messages = [];
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error('register timed out'));
    }, 8_000);
    ws.once('open', () => ws.send(JSON.stringify({ type: 'register', ...fields })));
    ws.on('message', (data) => {
      const message = JSON.parse(data.toString());
      messages.push(message);
      if (messages.length === 1) {
        clearTimeout(timer);
        resolve({ ws, reply: message, messages });
      }
    });
    ws.once('unexpected-response', (request, response) => {
      clearTimeout(timer);
      response.resume();
      resolve({ ws, reply: { type: 'http', status: response.statusCode }, messages });
    });
    ws.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

// A pooled data socket that records what the server forwards into it.
export function openDataSocket(port, token, subdomain, wsOptions = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/_data?tunnel=${subdomain}`, {
      headers: { Authorization: `Bearer ${token}` },
      ...wsOptions,
    });
    const chunks = [];
    ws.on('message', (data) => chunks.push(Buffer.from(data)));
    ws.received = () => Buffer.concat(chunks);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

// A visitor speaking raw bytes to the public listener.
export function visitor(port) {
  const socket = net.connect(port, '127.0.0.1');
  const chunks = [];
  socket.on('data', (chunk) => chunks.push(chunk));
  socket.received = () => Buffer.concat(chunks);
  socket.ended = new Promise((resolve) => {
    socket.once('close', () => resolve(Buffer.concat(chunks)));
  });
  socket.on('error', () => {});
  return socket;
}
