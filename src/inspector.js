// Local request inspector for the client: http://127.0.0.1:4040 (or the next
// free port). Shows each request with its headers and bodies and can replay
// one against the local service. Only reachable on loopback, and only under
// the loopback host names, so a web page cannot read captured requests
// through DNS rebinding.
import http from 'node:http';
import zlib from 'node:zlib';
import { BodyFramer, hhmmss, logWarn } from './util.js';
import { BASE_CSS } from './pages.js';

const HOST = '127.0.0.1';
const PORT_ATTEMPTS = 10;
const MAX_ENTRIES = 100;
const BODY_LIMIT = 256 * 1024; // bytes kept per request or response body
const HEAD_LIMIT = 64 * 1024;
const REPLAY_TIMEOUT_MS = 30_000;
const DECODED_LIMIT = 4 * 1024 * 1024;
const CRLF2 = Buffer.from('\r\n\r\n');

export class Inspector {
  // origin() returns the tunnel's public URL, for "Copy as cURL".
  constructor({ port = 4040, dial = null, origin = () => null, maxEntries = MAX_ENTRIES, bodyLimit = BODY_LIMIT } = {}) {
    this.port = port;
    this.dial = dial;
    this.origin = origin;
    this.maxEntries = maxEntries;
    this.bodyLimit = bodyLimit;
    this.entries = [];
    this.nextId = 1;
    this.server = null;
    this.url = null;
  }

  // One exchange per tunnel connection; the client feeds it the bytes it
  // writes to the local service and the bytes it reads back.
  record({ remote = '-', replayOf = null } = {}) {
    const exchange = new Exchange(this.nextId, { remote, replayOf, bodyLimit: this.bodyLimit });
    this.nextId += 1;
    this.entries.push(exchange);
    if (this.entries.length > this.maxEntries) this.entries.shift();
    return exchange;
  }

  find(id) {
    return this.entries.find((entry) => entry.id === id) ?? null;
  }

  replay(id) {
    const original = this.find(id);
    if (!original) return { status: 404, error: 'no such request' };
    if (!this.dial) return { status: 409, error: 'replay is not available here' };
    const bytes = original.replayBytes();
    if (!bytes) return { status: 409, error: original.replayProblem() };

    const exchange = this.record({ remote: 'replay', replayOf: id });
    let socket;
    try {
      socket = this.dial();
    } catch (error) {
      exchange.end({ error: error.message });
      return { status: 201, id: exchange.id };
    }
    socket.setTimeout(REPLAY_TIMEOUT_MS, () => socket.destroy(new Error('no response in 30s')));
    socket.on('data', (chunk) => exchange.response(chunk));
    socket.on('error', (error) => exchange.fail(error.code ?? error.message));
    socket.on('close', () => exchange.end());
    exchange.request(bytes);
    socket.write(bytes);
    return { status: 201, id: exchange.id };
  }

  start(onReady = () => {}) {
    const attempt = (port, triesLeft) => {
      const server = http.createServer((req, res) => this.handle(req, res));
      server.on('clientError', (err, socket) => socket.destroy());
      server.once('error', (err) => {
        server.close();
        if (err.code === 'EADDRINUSE' && triesLeft > 1) {
          attempt(port + 1, triesLeft - 1);
          return;
        }
        logWarn(`inspector not available on http://${HOST}:${port} (${err.code ?? err.message})`);
        this.server = null;
        this.url = null;
        onReady(null, err);
      });
      server.listen(port, HOST, () => {
        this.port = server.address().port;
        this.url = `http://${HOST}:${this.port}`;
        onReady(this.url, null);
      });
      server.unref();
      this.server = server;
    };
    attempt(this.port, PORT_ATTEMPTS);
    return this;
  }

  stop() {
    if (this.server) {
      this.server.close();
      this.server = null;
    }
  }

  allowedHost(host) {
    const value = String(host ?? '').toLowerCase();
    return value === `127.0.0.1:${this.port}` || value === `localhost:${this.port}`;
  }

  handle(req, res) {
    if (!this.allowedHost(req.headers.host)) {
      return send(res, 403, 'text/plain; charset=utf-8', 'porthop inspector: use http://127.0.0.1 or http://localhost\n');
    }
    let path = '/';
    try {
      path = new URL(req.url, 'http://inspector.invalid').pathname;
    } catch {
      return sendJson(res, 400, { error: 'bad request' });
    }

    if (req.method === 'POST') {
      // A custom header cannot be sent cross-origin without a CORS
      // preflight, which this server never approves.
      if (req.headers['x-porthop-inspector'] !== '1') {
        return sendJson(res, 403, { error: 'missing X-Porthop-Inspector header' });
      }
      req.resume();
      const replay = /^\/api\/requests\/(\d+)\/replay$/.exec(path);
      if (replay) {
        const result = this.replay(Number(replay[1]));
        return sendJson(res, result.status, result.error ? { error: result.error } : { id: result.id });
      }
      if (path === '/api/clear') {
        this.entries = [];
        return sendJson(res, 200, { ok: true });
      }
      return sendJson(res, 404, { error: 'not found' });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendJson(res, 405, { error: 'method not allowed' });
    }

    if (path === '/' || path === '/index.html') return send(res, 200, 'text/html; charset=utf-8', PAGE_HTML);
    if (path === '/app.js') return send(res, 200, 'text/javascript; charset=utf-8', PAGE_JS);
    if (path === '/app.css') return send(res, 200, 'text/css; charset=utf-8', PAGE_CSS);
    if (path === '/api/requests') {
      return sendJson(res, 200, { requests: this.entries.map((entry) => entry.summary()).reverse() });
    }
    const one = /^\/api\/requests\/(\d+)$/.exec(path);
    if (one) {
      const entry = this.find(Number(one[1]));
      return entry ? sendJson(res, 200, entry.details(this.origin())) : sendJson(res, 404, { error: 'no such request' });
    }
    // The 1.0 inspector's JSON endpoint.
    if (path === '/json') {
      return sendJson(res, 200, { requests: this.entries.map((entry) => entry.summary()).reverse() });
    }
    return sendJson(res, 404, { error: 'not found' });
  }
}

// ---------------------------------------------------------------------------
// One request/response pair as raw bytes, parsed lazily for display.
// ---------------------------------------------------------------------------
class Exchange {
  constructor(id, { remote, replayOf, bodyLimit }) {
    this.id = id;
    this.remote = remote;
    this.replayOf = replayOf;
    this.bodyLimit = bodyLimit;
    this.startedAt = Date.now();
    this.time = hhmmss();
    this.finishedAt = null;
    this.error = null;
    this.req = new Side(bodyLimit);
    this.res = new Side(bodyLimit);
    this.websocket = false;
  }

  request(chunk) {
    this.req.feed(chunk);
  }

  response(chunk) {
    if (this.websocket) {
      this.res.size += chunk.length;
      return;
    }
    this.res.feed(chunk);
    // Interim responses (100 Continue, 103 Early Hints) precede the real one.
    while (this.res.head && isInterim(this.res.head.line)) {
      const rest = this.res.restart();
      if (rest.length === 0) break;
      this.res.feed(rest);
    }
    if (this.res.head && /^HTTP\/\d\.\d 101\b/.test(this.res.head.line)) this.websocket = true;
  }

  fail(error) {
    if (!this.error) this.error = String(error);
  }

  end({ error } = {}) {
    if (error) this.fail(error);
    if (this.finishedAt === null) this.finishedAt = Date.now();
  }

  summary() {
    const head = this.req.head;
    const statusLine = this.res.head?.line ?? '';
    const status = /^HTTP\/\d\.\d (\d{3})/.exec(statusLine)?.[1];
    return {
      id: this.id,
      time: this.time,
      method: head?.method ?? '?',
      path: head?.target ?? '?',
      status: status ? Number(status) : null,
      duration: this.finishedAt === null ? null : this.finishedAt - this.startedAt,
      remote: this.remote,
      replayOf: this.replayOf,
      websocket: this.websocket,
      error: this.error,
      pending: this.finishedAt === null,
    };
  }

  details(origin = null) {
    const replayProblem = this.replayProblem();
    return {
      ...this.summary(),
      canReplay: replayProblem === null,
      replayProblem,
      curl: this.curl(origin),
      request: this.req.head ? {
        line: this.req.head.line,
        headers: this.req.head.headers,
        body: this.req.describe(),
      } : null,
      response: this.res.head ? {
        line: this.res.head.line,
        headers: this.res.head.headers,
        body: this.websocket ? { size: this.res.size, text: null, note: 'WebSocket frames are not captured' } : this.res.describe(),
      } : null,
    };
  }

  // The request as a curl command against the public URL. Headers the
  // tunnel or curl sets on its own are left out.
  curl(origin) {
    const head = this.req.head;
    if (!head?.method || !head.target) return null;
    const host = this.req.header('host');
    const base = (origin || (host ? `https://${host}` : '')).replace(/\/+$/, '');
    if (!base) return null;
    const url = /^https?:\/\//i.test(head.target) ? head.target : `${base}${head.target}`;
    const method = head.method === 'HEAD' ? ' --head' : head.method === 'GET' ? '' : ` -X ${head.method}`;
    const args = [`curl${method} ${shellQuote(url)}`];
    if (this.req.header('accept-encoding')) args.push('--compressed');
    for (const [name, value] of head.headers) {
      if (!CURL_SKIPPED_HEADERS.has(name.toLowerCase())) args.push(`-H ${shellQuote(`${name}: ${value}`)}`);
    }
    let note = null;
    if (this.req.size > 0) {
      const body = this.req.describe();
      if (typeof body.text === 'string' && !body.truncated) {
        args.push(`--data-binary ${shellQuote(body.text)}`);
      } else {
        note = body.truncated ? 'The body was too large to keep and is left out.' : 'The binary body is left out.';
      }
    }
    return { command: args.join(' \\\n  '), note };
  }

  replayProblem() {
    if (!this.req.head) return 'the request head was not captured';
    if (this.websocket || this.req.header('upgrade')) return 'WebSocket upgrades cannot be replayed';
    if (this.req.truncated) return `the body is larger than ${Math.round(this.bodyLimit / 1024)} KiB and was not kept in full`;
    return null;
  }

  // The captured request, asking the local service to close afterwards so
  // the replay ends with its response.
  replayBytes() {
    if (this.replayProblem()) return null;
    const lines = [this.req.head.line];
    for (const [name, value] of this.req.head.headers) {
      if (/^(connection|keep-alive|proxy-connection)$/i.test(name)) continue;
      lines.push(`${name}: ${value}`);
    }
    lines.push('Connection: close');
    return Buffer.concat([Buffer.from(`${lines.join('\r\n')}\r\n\r\n`, 'latin1'), ...this.req.body]);
  }
}

// The bytes of one direction: a head, then a body kept up to a limit.
class Side {
  constructor(bodyLimit) {
    this.bodyLimit = bodyLimit;
    this.pending = [];
    this.head = null;
    this.body = [];
    this.kept = 0;
    this.size = 0;
    this.truncated = false;
    this.headTooLarge = false;
  }

  feed(chunk) {
    if (this.head || this.headTooLarge) {
      this.keep(chunk);
      return;
    }
    const joined = this.pending.length === 0 ? chunk : Buffer.concat([...this.pending, chunk]);
    const end = joined.indexOf(CRLF2);
    if (end === -1) {
      if (joined.length > HEAD_LIMIT) {
        this.headTooLarge = true;
        this.pending = [];
      } else {
        this.pending.push(chunk);
      }
      return;
    }
    this.pending = [];
    this.head = parseHead(joined.latin1Slice(0, end));
    this.keep(joined.subarray(end + 4));
  }

  keep(chunk) {
    if (chunk.length === 0) return;
    this.size += chunk.length;
    const room = this.bodyLimit - this.kept;
    if (room > 0) {
      const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
      this.body.push(Buffer.from(part));
      this.kept += part.length;
    }
    if (chunk.length > room) this.truncated = true;
  }

  // Drops an interim head and returns the bytes that followed it.
  restart() {
    const rest = Buffer.concat(this.body);
    this.head = null;
    this.body = [];
    this.kept = 0;
    this.size = 0;
    this.truncated = false;
    return rest;
  }

  header(name) {
    const wanted = name.toLowerCase();
    return this.head?.headers.find(([key]) => key.toLowerCase() === wanted)?.[1];
  }

  describe() {
    return describeBody({
      contentType: this.header('content-type'),
      transferEncoding: this.header('transfer-encoding'),
      contentEncoding: this.header('content-encoding'),
      data: Buffer.concat(this.body),
      size: this.size,
      truncated: this.truncated,
    });
  }
}

const CURL_SKIPPED_HEADERS = new Set([
  'host', 'content-length', 'connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'te',
  'upgrade', 'accept-encoding', 'x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host', 'x-real-ip',
]);

// POSIX shell single quotes.
function shellQuote(text) {
  return `'${String(text).replace(/'/g, "'\\''")}'`;
}

function isInterim(statusLine) {
  return /^HTTP\/\d\.\d 1\d\d/.test(statusLine) && !/^HTTP\/\d\.\d 101\b/.test(statusLine);
}

function parseHead(text) {
  const lines = text.split('\r\n');
  const line = lines[0];
  const [method, target] = line.split(' ');
  const headers = [];
  for (const raw of lines.slice(1)) {
    const colon = raw.indexOf(':');
    if (colon > 0) headers.push([raw.slice(0, colon).trim(), raw.slice(colon + 1).trim()]);
  }
  return { line, method, target, headers };
}

// Turns a captured body into something to show: un-chunked, decompressed
// when it was captured whole, and as text when it looks like text.
export function describeBody({ contentType = '', transferEncoding = '', contentEncoding = '', data, size, truncated }) {
  const type = String(contentType ?? '').toLowerCase();
  const base = { size, truncated, contentType: type || null };
  if (size === 0) return { ...base, text: '' };
  let bytes = data;
  let complete = !truncated;
  if (/chunked/i.test(transferEncoding ?? '')) {
    const framer = new BodyFramer('chunked');
    const parts = [];
    framer.consume(bytes, (part) => parts.push(part));
    bytes = Buffer.concat(parts);
    if (!framer.done || framer.error) complete = false;
  }
  const coding = String(contentEncoding ?? '').trim().toLowerCase();
  if (coding && coding !== 'identity') {
    const decoded = complete ? decompress(coding, bytes) : null;
    if (!decoded) {
      return { ...base, text: null, note: `${coding}-compressed${complete ? '' : ', not captured in full'}` };
    }
    bytes = decoded;
  }
  if (looksTextual(type, bytes)) return { ...base, text: bytes.toString('utf8') };
  return { ...base, text: null, note: 'binary' };
}

function decompress(coding, bytes) {
  const options = { maxOutputLength: DECODED_LIMIT };
  try {
    if (coding === 'gzip' || coding === 'x-gzip') return zlib.gunzipSync(bytes, options);
    if (coding === 'br') return zlib.brotliDecompressSync(bytes, options);
    if (coding === 'deflate') {
      try {
        return zlib.inflateSync(bytes, options);
      } catch {
        return zlib.inflateRawSync(bytes, options);
      }
    }
    if (coding === 'zstd' && typeof zlib.zstdDecompressSync === 'function') return zlib.zstdDecompressSync(bytes, options);
  } catch {
    /* shown as compressed */
  }
  return null;
}

const TEXT_TYPE = /^(text\/|application\/(json|[^;]*\+json|xml|[^;]*\+xml|javascript|ecmascript|x-www-form-urlencoded|graphql|yaml|x-yaml|x-ndjson|csv))/;

function looksTextual(type, bytes) {
  if (TEXT_TYPE.test(type)) return true;
  if (type && !type.startsWith('application/octet-stream')) return false;
  if (bytes.subarray(0, 4096).includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

function send(res, status, contentType, body) {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  });
  res.end(body);
}

function sendJson(res, status, value) {
  send(res, status, 'application/json; charset=utf-8', JSON.stringify(value));
}

const PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Inspector · porthop</title>
<link rel="stylesheet" href="/app.css">
<script src="/app.js" defer></script>
</head>
<body>
<header class="bar">
  <span class="mark">porthop</span>
  <span class="muted">inspector</span>
  <span id="count" class="count muted"></span>
  <button id="clear" class="quiet small">Clear</button>
</header>
<main>
  <section class="list" aria-label="Requests">
    <table>
      <thead><tr><th>Time</th><th>Method</th><th>Path</th><th>Status</th><th>Duration</th></tr></thead>
      <tbody id="rows"></tbody>
    </table>
    <p id="empty">No requests yet. Open your public address and they appear here.</p>
  </section>
  <section id="detail" class="detail" aria-label="Request details">
    <p class="muted">Select a request to see its headers and body.</p>
  </section>
</main>
</body>
</html>`;

const PAGE_CSS = `${BASE_CSS}
body{height:100vh;display:flex;flex-direction:column}
.bar{display:flex;align-items:center;gap:12px;padding:14px 20px;border-bottom:1px solid var(--line)}
.count{font-size:13px}
#clear{margin-left:auto}
.small{padding:5px 11px;font-size:13px}
main{flex:1;min-height:0;display:grid;grid-template-columns:minmax(0,1.1fr) minmax(0,1fr)}
.list{overflow:auto;border-right:1px solid var(--line)}
table{border-collapse:collapse;width:100%;font:13px var(--mono)}
th{position:sticky;top:0;background:var(--bg);text-align:left;color:var(--muted);font:500 11px var(--sans);text-transform:uppercase;letter-spacing:.05em;padding:10px 14px;border-bottom:1px solid var(--line)}
td{padding:9px 14px;border-bottom:1px solid var(--line);white-space:nowrap}
td.path{max-width:320px;overflow:hidden;text-overflow:ellipsis}
tbody tr{cursor:pointer}
tbody tr:hover{background:var(--soft)}
tbody tr.selected{background:var(--soft);box-shadow:inset 2px 0 0 var(--fg)}
.s2{color:var(--ok)}.s4,.s5,.err{color:var(--bad)}
#empty{padding:24px 20px;color:var(--muted)}
.detail{overflow:auto;padding:22px 24px}
.detail h2{font:600 15px var(--mono);margin:0 0 4px;overflow-wrap:anywhere}
.meta{font-size:13px;color:var(--muted)}
.actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:16px 0 4px}
.actions .muted{font-size:13px}
.detail h3{font:500 11px var(--sans);text-transform:uppercase;letter-spacing:.05em;color:var(--muted);margin:26px 0 10px}
.line{font:13px var(--mono);margin-bottom:10px;overflow-wrap:anywhere}
dl{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:4px 16px;margin:0;font:12.5px var(--mono)}
dt{color:var(--muted)}
dd{margin:0;overflow-wrap:anywhere}
.body-meta{font-size:13px;color:var(--muted);margin-top:14px}
pre{background:var(--soft);border:1px solid var(--line);border-radius:8px;padding:12px 14px;margin:8px 0 0;white-space:pre-wrap;overflow-wrap:anywhere;max-height:420px;overflow:auto}
.error{color:var(--bad)}
@media(max-width:820px){body{height:auto}main{grid-template-columns:1fr}.list{border-right:0;max-height:45vh}}`;

const PAGE_JS = `'use strict';
const $ = (id) => document.getElementById(id);
let selected = null;
let lastList = '';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

async function api(path, options = {}) {
  const response = await fetch(path, options);
  const value = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(value.error || 'Request failed');
  return value;
}

function duration(ms) {
  if (ms === null || ms === undefined) return '…';
  if (ms < 1000) return Math.max(1, Math.round(ms)) + ' ms';
  return (ms / 1000).toFixed(ms < 10000 ? 2 : 1) + ' s';
}

function statusCell(entry) {
  if (entry.error) return el('td', 'err', entry.status || 'Error');
  if (entry.status === null) return el('td', 'muted', entry.pending ? '…' : '-');
  return el('td', 's' + String(entry.status)[0], entry.status);
}

function renderList(requests) {
  const signature = JSON.stringify(requests) + selected;
  if (signature === lastList) return;
  lastList = signature;
  $('count').textContent = requests.length ? requests.length + (requests.length === 1 ? ' request' : ' requests') : '';
  $('empty').hidden = requests.length > 0;
  const rows = $('rows');
  rows.replaceChildren();
  for (const entry of requests) {
    const row = el('tr');
    if (entry.id === selected) row.className = 'selected';
    row.append(el('td', 'muted', entry.time));
    row.append(el('td', '', entry.websocket ? 'WS' : entry.method));
    const path = el('td', 'path', (entry.replayOf ? '↻ ' : '') + entry.path);
    path.title = entry.path;
    row.append(path, statusCell(entry), el('td', 'muted', duration(entry.duration)));
    row.addEventListener('click', () => select(entry.id));
    rows.append(row);
  }
}

function headerList(headers) {
  const list = el('dl');
  for (const [name, value] of headers) list.append(el('dt', '', name), el('dd', '', value));
  return list;
}

function bodyBlock(body) {
  const box = el('div');
  if (!body || body.size === 0) {
    box.append(el('p', 'body-meta', 'No body'));
    return box;
  }
  const facts = [body.size + ' bytes'];
  if (body.contentType) facts.push(body.contentType);
  if (body.truncated) facts.push('only the start was kept');
  box.append(el('p', 'body-meta', facts.join(' · ')));
  if (body.text === null) {
    box.append(el('p', 'body-meta', 'Not shown: ' + (body.note || 'binary')));
    return box;
  }
  let text = body.text;
  if (/json/.test(body.contentType || '')) {
    try {
      text = JSON.stringify(JSON.parse(text), null, 2);
    } catch {}
  }
  box.append(el('pre', '', text));
  return box;
}

function flash(button, text) {
  const label = button.textContent;
  button.textContent = text;
  setTimeout(() => { button.textContent = label; }, 1500);
}

async function select(id) {
  selected = id;
  const detail = $('detail');
  let entry;
  try {
    entry = await api('/api/requests/' + id);
  } catch (error) {
    detail.replaceChildren(el('p', 'error', error.message));
    return;
  }
  const parts = [el('h2', '', entry.method + ' ' + entry.path)];
  const meta = [entry.time, duration(entry.duration), 'from ' + entry.remote];
  if (entry.replayOf) meta.push('replay of #' + entry.replayOf);
  parts.push(el('p', 'meta', meta.join(' · ')));
  if (entry.error) parts.push(el('p', 'error', entry.error));

  const actions = el('div', 'actions');
  const replay = el('button', 'small', 'Replay');
  replay.disabled = !entry.canReplay;
  replay.addEventListener('click', async () => {
    replay.disabled = true;
    try {
      const result = await api('/api/requests/' + entry.id + '/replay', {
        method: 'POST',
        headers: { 'X-Porthop-Inspector': '1' },
      });
      await refresh();
      await select(result.id);
    } catch (error) {
      replay.disabled = false;
      replay.title = error.message;
    }
  });
  actions.append(replay);
  if (entry.curl) {
    const curl = el('button', 'quiet small', 'Copy as cURL');
    curl.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(entry.curl.command);
        flash(curl, 'Copied');
      } catch {
        detail.append(el('pre', '', entry.curl.command));
      }
    });
    actions.append(curl);
  }
  const notes = [];
  if (!entry.canReplay && entry.replayProblem) notes.push('Replay is off: ' + entry.replayProblem + '.');
  if (entry.curl && entry.curl.note) notes.push(entry.curl.note);
  if (notes.length) actions.append(el('span', 'muted', notes.join(' ')));
  parts.push(actions);

  if (entry.request) {
    parts.push(el('h3', '', 'Request'), el('p', 'line', entry.request.line), headerList(entry.request.headers), bodyBlock(entry.request.body));
  }
  parts.push(el('h3', '', 'Response'));
  if (entry.response) {
    parts.push(el('p', 'line', entry.response.line), headerList(entry.response.headers), bodyBlock(entry.response.body));
  } else {
    parts.push(el('p', 'muted', entry.pending ? 'Waiting for the app…' : 'No response.'));
  }
  detail.replaceChildren(...parts);
  lastList = '';
  if (entry.pending) setTimeout(() => { if (selected === entry.id) select(entry.id); }, 1000);
}

async function refresh() {
  try {
    const result = await api('/api/requests');
    renderList(result.requests);
  } catch {}
}

$('clear').addEventListener('click', async () => {
  await api('/api/clear', { method: 'POST', headers: { 'X-Porthop-Inspector': '1' } }).catch(() => {});
  selected = null;
  $('detail').replaceChildren(el('p', 'muted', 'Select a request to see its headers and body.'));
  await refresh();
});

refresh();
setInterval(() => {
  if (!document.hidden) refresh();
}, 1000);
`;
