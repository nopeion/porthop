// porthop server: one raw net listener on :8080 that handles BOTH planes:
//
//   * public traffic for <sub>.<domain>  -> piped through an idle pooled data
//     WebSocket to the tunnel owner's local service,
//   * control-plane traffic on the bare domain: /_control and /_data
//     WebSocket upgrades (routed into an internal http.Server via
//     emit('connection')) and the on_demand-TLS ask endpoint on 127.0.0.1.
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import process from 'node:process';
import {
  VERSION,
  SUBDOMAIN_RE,
  RESERVED_SUBDOMAINS,
  ansi,
  colorize,
  hhmmss,
  logInfo,
  logWarn,
  logError,
  parsePort,
  parsePortOrZero,
  stripHostPort,
  subdomainFromHost,
  parseRequestHead,
  randomSubdomain,
  tokensMatch,
  errors,
  destroyQuietly,
  terminateQuietly,
  closeQuietly,
} from './util.js';

// ws is CJS; createRequire is the dependable way to import it from ESM.
import { createRequire } from 'node:module';
import { TokenStore } from './token-store.js';
import { AdminPanel } from './admin.js';
const require = createRequire(import.meta.url);

const { WebSocketServer, WebSocket, createWebSocketStream } = require('ws');

const CONTROL_PATH = '/_control';
const DATA_PATH = '/_data';
const HEAD_WAIT_MS = 10_000; // max time to buffer the request head
const REQUEST_HEAD_MAX = 32 * 1024; // 431 beyond this
const WAIT_FOR_IDLE_MS = 3_000; // wait for a free pool socket before 503
const PING_INTERVAL_MS = 20_000; // control/data liveness sweep
const RATE_LIMIT_PER_SEC = 100; // new visitor connections per tunnel
const MAX_TUNNELS_PER_TOKEN = 5;
const MAX_TAKE_TRIES = 8; // stale pooled sockets skipped before giving up
const STATUS_TEXT = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 408: 'Request Timeout', 426: 'Upgrade Required' };

// Simple token bucket: RATE_LIMIT_PER_SEC new connections per tunnel per second.
class TokenBucket {
  constructor(capacity = RATE_LIMIT_PER_SEC) {
    this.capacity = capacity;
    this.tokens = capacity;
    this.updated = Date.now();
  }

  take(now = Date.now()) {
    this.tokens = Math.min(this.capacity, this.tokens + ((now - this.updated) / 1000) * RATE_LIMIT_PER_SEC);
    this.updated = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

// One registered tunnel: the control socket plus its pool of idle data sockets.
class Tunnel {
  constructor({ subdomain, token, name, control }) {
    this.subdomain = subdomain;
    this.token = token;
    this.name = name;
    this.control = control;
    this.idle = []; // pooled data WebSockets
    this.waiters = new Set(); // public connections waiting for a pool socket
    this.bucket = new TokenBucket();
    this.createdAt = Date.now();
    this.dead = false;
  }

  poolPush(ws) {
    this.idle.push(ws);
    this.serveWaiters();
  }

  poolTake() {
    const ws = this.idle.shift() ?? null;
    if (ws) ws._pooled = false;
    return ws;
  }

  poolRemove(ws) {
    const i = this.idle.indexOf(ws);
    if (i !== -1) {
      this.idle.splice(i, 1);
      ws._pooled = false;
    }
  }

  // Hands idle sockets to waiting visitor connections (dispatch order).
  serveWaiters() {
    while (this.waiters.size > 0 && this.idle.length > 0) {
      const waiter = this.waiters.values().next().value;
      this.waiters.delete(waiter);
      waiter.notify(this.poolTake());
    }
  }

  // Terminates every waiting public connection and the pool.
  failWaiters() {
    const list = Array.from(this.waiters);
    this.waiters.clear();
    for (const waiter of list) waiter.notify(null);
  }

  destroy() {
    if (this.dead) return;
    this.dead = true;
    for (const ws of this.idle.splice(0, this.idle.length)) {
      ws._pooled = false;
      terminateQuietly(ws);
    }
    this.failWaiters();
    terminateQuietly(this.control);
  }
}

export function runServer(opts) {
  // ----- options -----------------------------------------------------------
  const port = parsePort(opts.port ?? 8080, '--port');
  const askPort = opts['ask-port'] == null ? 8081 : parsePortOrZero(opts['ask-port'], '--ask-port');
  const bindHost = opts.host ?? '0.0.0.0';
  const domainRaw = String(opts.domain ?? '').trim();
  if (!domainRaw) {
    throw new TypeError('porthop server requires --domain <host> (the DNS name pointed at this VPS)');
  }
  if (/\s/.test(domainRaw)) throw new TypeError('--domain must be a single hostname');
  const baseDomain = stripHostPort(domainRaw);
  const scheme = opts.scheme === 'http' ? 'http' : 'https';
  const tokensPath = path.resolve(process.cwd(), opts.tokens ?? 'tokens.json');
  const cliTokens = [];
  for (const t of Array.isArray(opts.token) ? opts.token : []) {
    if (typeof t === 'string' && t.length > 0 && !/\s/.test(t)) cliTokens.push(t);
  }

  const store = new TokenStore(tokensPath, cliTokens);
  const reloadTokens = () => {
    store.reload();
    closeRevokedTunnels();
  };
  store.watch(closeRevokedTunnels, opts.tokensWatchIntervalMs ?? 2000);
  try {
    process.on('SIGHUP', reloadTokens);
  } catch {
    /* platforms without SIGHUP */
  }
  const registry = new Map(); // subdomain -> Tunnel
  const publicConns = new Set();
  const internalConns = new Set();
  let shuttingDown = false;

  // Requests to the bare domain (or to localhost when testing without Caddy)
  // belong to the control plane.
  const isInternalHost = (host) =>
    host === baseDomain ||
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '[::1]' ||
    host === stripHostPort(bindHost);

  // ----- small helpers -----------------------------------------------------
  function countTunnelsFor(token) {
    let n = 0;
    for (const t of registry.values()) if (tokensMatch(token, t.token)) n += 1;
    return n;
  }

  function sendWsJson(ws, obj) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify(obj));
      } catch {
        /* the close handler cleans up */
      }
    }
  }

  function connEnd(conn, buf) {
    if (conn?._porthopHeadOnly && Buffer.isBuffer(buf)) {
      const separator = buf.indexOf('\r\n\r\n');
      if (separator !== -1) buf = buf.subarray(0, separator + 4);
    }
    if (conn && !conn.destroyed && !conn.writableEnded) {
      try {
        conn.end(buf);
        return;
      } catch {
        /* fall through */
      }
    }
    destroyQuietly(conn);
  }

  function rejectRegister(ws, message, code = 1008) {
    sendWsJson(ws, { type: 'error', message });
    closeQuietly(ws, code, message.slice(0, 120));
  }

  function destroyTunnel(tunnel) {
    if (registry.get(tunnel.subdomain) !== tunnel) return;
    registry.delete(tunnel.subdomain);
    logInfo(`${colorize(ansi.cyan, tunnel.subdomain)}: tunnel closed (${tunnel.name})`);
    tunnel.destroy();
  }

  // A token removed from the file (revoked outside the panel) must not keep
  // serving the tunnels it already opened.
  function closeRevokedTunnels() {
    for (const tunnel of [...registry.values()]) {
      if (!store.find(tunnel.token)) destroyTunnel(tunnel);
    }
  }

  // TUNL_* are the pre-rename variable names. Servers installed before the
  // rename still set them, so keep reading them until those are migrated.
  const adminPassword = opts.adminPassword ?? process.env.PORTHOP_ADMIN_PASSWORD ?? process.env.TUNL_ADMIN_PASSWORD;
  const adminPanel = adminPassword
    ? new AdminPanel({
      password: adminPassword,
      domain: baseDomain,
      scheme,
      store,
      registry,
      onTokenRevoked: (token) => {
        for (const tunnel of [...registry.values()]) {
          if (tokensMatch(tunnel.token, token)) destroyTunnel(tunnel);
        }
      },
    })
    : null;

  // ----- control socket ----------------------------------------------------
  function setupControl(ws) {
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });
    ws.on('error', () => terminateQuietly(ws));
    ws.on('close', () => {
      if (ws.tunnel) destroyTunnel(ws.tunnel);
    });
    ws.on('message', (data, isBinary) => {
      let msg = null;
      if (!isBinary) {
        try {
          const parsed = JSON.parse(data.toString());
          if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string') msg = parsed;
        } catch {
          msg = null;
        }
      }
      if (!msg) return terminateQuietly(ws);
      if (ws.tunnel) return terminateQuietly(ws); // one registration per socket
      if (msg.type !== 'register') return rejectRegister(ws, 'unknown message; expected register');
      handleRegister(ws, msg);
    });
  }

  function handleRegister(ws, msg) {
    const entry = ws.tokenEntry;
    if (!entry) return closeQuietly(ws, 1008, 'unauthenticated');

    let subdomain = typeof msg.subdomain === 'string' ? msg.subdomain.toLowerCase().trim() : undefined;
    if (subdomain === '') subdomain = undefined;
    if (subdomain === undefined) subdomain = entry.subdomain;

    if (subdomain !== undefined && !SUBDOMAIN_RE.test(subdomain)) {
      return rejectRegister(
        ws,
        `invalid subdomain "${subdomain}". Must match ${SUBDOMAIN_RE} and not be reserved`,
      );
    }
    if (subdomain !== undefined && RESERVED_SUBDOMAINS.has(subdomain)) {
      return rejectRegister(ws, `subdomain "${subdomain}" is reserved`);
    }
    if (subdomain !== undefined && store.isReservedForOtherToken(ws.token, subdomain)) {
      return rejectRegister(ws, `subdomain "${subdomain}" is reserved for another token`);
    }
    if (subdomain !== undefined && entry.allowed_subdomains && !entry.allowed_subdomains.includes(subdomain) && subdomain !== entry.subdomain) {
      return rejectRegister(ws, `subdomain "${subdomain}" is not allowed for your token`);
    }
    if (subdomain !== undefined && registry.has(subdomain)) {
      return rejectRegister(ws, `subdomain "${subdomain}" is already in use`);
    }
    if (countTunnelsFor(ws.token) >= MAX_TUNNELS_PER_TOKEN) {
      return rejectRegister(ws, `token limit reached (max ${MAX_TUNNELS_PER_TOKEN} simultaneous tunnels)`);
    }

    if (subdomain === undefined) {
      // Tokens with an allow-list pick a free one from it; otherwise random.
      const wanted = entry.allowed_subdomains && entry.allowed_subdomains.length > 0
        ? entry.allowed_subdomains.filter((s) =>
          !registry.has(s) && !store.isReservedForOtherToken(ws.token, s),
        )
        : null;
      if (wanted && wanted.length === 0) {
        return rejectRegister(ws, 'every subdomain allowed for your token is currently in use');
      }
      for (let i = 0; i < 12; i += 1) {
        const cand = wanted ? wanted[Math.floor(Math.random() * wanted.length)] : randomSubdomain(6);
        if (!registry.has(cand) && !store.isReservedForOtherToken(ws.token, cand)) {
          subdomain = cand;
          break;
        }
      }
    }
    if (subdomain === undefined) {
      return rejectRegister(ws, 'could not assign a free subdomain, try again');
    }

    const tunnel = new Tunnel({ subdomain, token: ws.token, name: entry.name, control: ws });
    ws.tunnel = tunnel;
    registry.set(subdomain, tunnel);

    const url = `${scheme}://${subdomain}.${domainRaw}`;
    sendWsJson(ws, { type: 'registered', url, subdomain });
    logInfo(`${colorize(ansi.cyan, subdomain)}: tunnel registered (${entry.name}) -> ${colorize(ansi.bold, url)}`);
  }

  // ----- data sockets (the idle pool) --------------------------------------
  function setupDataSocket(tunnel, ws) {
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });
    ws.on('error', () => terminateQuietly(ws));
    ws.on('close', () => {
      if (ws._pooled) tunnel.poolRemove(ws);
    });
    ws._pooled = true;
    tunnel.poolPush(ws);
  }

  // -----------------------------------------------------------------------
  // Internal http server: hosts /_control and /_data upgrades on the shared
  // port. The net listener feeds it raw sockets with emit('connection').
  // -----------------------------------------------------------------------
  const wss = new WebSocketServer({ noServer: true });
  let internalServer = null;

  internalServer = http.createServer((req, res) => {
    let pathname = '/';
    try {
      pathname = new URL(req.url, 'http://internal.invalid').pathname;
    } catch {
      /* treated as / below */
    }
    if (pathname.startsWith('/_admin')) {
      if (!adminPanel) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('porthop: not found\n');
        return;
      }
      void adminPanel.handle(req, res, pathname).catch(() => {
        if (!res.headersSent) adminPanel.sendJson(res, 500, { error: 'internal error' });
        else res.destroy();
      });
      return;
    }
    if (pathname === '/' || pathname === '/_health') {
      const revision = process.env.PORTHOP_REVISION || process.env.TUNL_REVISION || 'dev';
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`porthop server v${VERSION} ${revision}\n`);
      return;
    }
    if (pathname === CONTROL_PATH || pathname === DATA_PATH) {
      res.writeHead(426, { Upgrade: 'websocket', 'Content-Type': 'text/plain' });
      res.end('porthop: WebSocket upgrade required\n');
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('porthop: not found\n');
  });
  internalServer.on('clientError', (err, socket) => {
    try {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      else destroyQuietly(socket);
    } catch {
      destroyQuietly(socket);
    }
  });
  internalServer.on('connection', (socket) => {
    internalConns.add(socket);
    socket.on('close', () => internalConns.delete(socket));
  });

  internalServer.on('upgrade', (req, socket, head) => {
    socket.on('error', () => destroyQuietly(socket));
    let url = null;
    try {
      url = new URL(req.url, 'http://internal.invalid');
    } catch {
      return destroyQuietly(socket);
    }
    if (url.pathname === CONTROL_PATH) {
      const auth = req.headers.authorization ?? '';
      const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
      const entry = store.find(bearer);
      if (!entry) return rejectPlain(socket, 401, 'porthop: invalid auth token');
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.token = bearer;
        ws.tokenEntry = entry;
        ws.tunnel = null;
        setupControl(ws);
      });
      return;
    }
    if (url.pathname === DATA_PATH) {
      const tunnel = registry.get(url.searchParams.get('tunnel') ?? '');
      const auth = req.headers.authorization ?? '';
      const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
      if (!tunnel || tunnel.dead || !tokensMatch(token, tunnel.token)) {
        return rejectPlain(socket, 403, 'porthop: unknown tunnel or invalid token');
      }
      wss.handleUpgrade(req, socket, head, (ws) => setupDataSocket(tunnel, ws));
      return;
    }
    rejectPlain(socket, 404, 'porthop: not found');
  });

  function rejectPlain(socket, status, text) {
    try {
      socket.write(
        `HTTP/1.1 ${status} ${STATUS_TEXT[status]} \r\nConnection: close\r\nContent-Length: ${text.length}\r\n\r\n${text}`,
      );
    } catch {
      /* ignore */
    }
    destroyQuietly(socket);
  }

  // -----------------------------------------------------------------------
  // Public side: sniff the request head, route by Host.
  // -----------------------------------------------------------------------
  function routeInternal(conn, buffered) {
    // Hand the buffered prefix back to the http parser before resuming.
    conn.pause();
    conn.removeAllListeners('data');
    conn.removeAllListeners('timeout');
    conn.setTimeout(0);
    internalServer.emit('connection', conn);
    conn.unshift(buffered);
    conn.resume();
  }

  function routePublic(conn, host, buffered, method) {
    conn._porthopHeadOnly = method === 'HEAD';
    const sub = subdomainFromHost(host, baseDomain);
    if (sub === undefined || sub === null || sub === '') {
      return connEnd(conn, errors.notFound());
    }
    conn.setTimeout(0); // head-wait timer no longer applies while proxying
    const tunnel = registry.get(sub);
    if (!tunnel || tunnel.dead) {
      return connEnd(conn, errors.notFound());
    }
    if (!tunnel.bucket.take()) {
      return connEnd(conn, errors.tooMany());
    }
    acquireAndProxy(conn, tunnel, buffered, MAX_TAKE_TRIES);
  }

  function acquireAndProxy(conn, tunnel, buffered, triesLeft) {
    const dataWs = tunnel.poolTake();
    if (!dataWs) {
      return waitForIdle(conn, tunnel, buffered, triesLeft);
    }
    if (dataWs.readyState !== WebSocket.OPEN) {
      // Stale pooled socket: prune and retry with the next one.
      terminateQuietly(dataWs);
      if (triesLeft > 0) return acquireAndProxy(conn, tunnel, buffered, triesLeft - 1);
      return connEnd(conn, errors.unavailable());
    }
    sendWsJson(tunnel.control, { type: 'need_more' });
    startProxy(conn, tunnel, dataWs, buffered);
  }

  // Visitor arrived on an empty pool: give the client up to 3s to deliver a
  // fresh data socket, otherwise answer 503.
  function waitForIdle(conn, tunnel, buffered, triesLeft) {
    let settled = false;
    const timer = setTimeout(() => settle(null), WAIT_FOR_IDLE_MS);
    const waiter = {
      notify: null,
    };
    const settle = (ws) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      tunnel.waiters.delete(waiter);
      if (conn.destroyed || conn.writableEnded) return;
      if (!ws) {
        return connEnd(conn, tunnel.dead ? errors.sessionEnded() : errors.unavailable());
      }
      if (ws.readyState !== WebSocket.OPEN) {
        // Raced with a dying socket: retry the acquire loop instead of
        // answering 503 for a transient miss.
        if (triesLeft > 0) return acquireAndProxy(conn, tunnel, buffered, triesLeft - 1);
        return connEnd(conn, errors.unavailable());
      }
      sendWsJson(tunnel.control, { type: 'need_more' });
      startProxy(conn, tunnel, ws, buffered);
    };
    waiter.notify = settle;
    tunnel.waiters.add(waiter);
  }

  function startProxy(conn, tunnel, dataWs, buffered) {
    const state = { visitorGotBytes: false, responseEnded: false, finished: false };

    const finish = () => {
      if (state.finished) return;
      state.finished = true;
      if (!state.responseEnded) {
        if (state.visitorGotBytes || conn.writableEnded || conn.destroyed) {
          destroyQuietly(conn);
        } else {
          connEnd(conn, tunnel.dead ? errors.sessionEnded() : errors.badGateway());
        }
      }
      terminateQuietly(dataWs);
    };

    // Manual bidirectional pump (not pipe) so FIN handling stays explicit:
    //  * the buffered request head (+ any early body bytes) is pushed first,
    //  * visitor FIN ("end") is NOT forwarded. HTTP message ends are
    //    in-band, and a half-closed request must not break the response,
    //  * local FIN (data socket read ends) flushes remaining bytes and ends
    //    the visitor, but only after bytes had reached the visitor,
    //  * abrupt close/error on either side destroys everything (no leaks).
    const wsStream = createWebSocketStream(dataWs);
    // A terminated data socket does not always surface through the Duplex
    // stream events (ws creates it with emitClose: false), so watch the
    // WebSocket's own 'close' to guarantee the 502/teardown path runs.
    // Once response bytes are flowing, though, ws has just pushed EOF into
    // wsStream and its 'end' handler below must finish the job: the last
    // bytes can still sit in wsStream (paused for a slow visitor) or in
    // conn's write buffer, and finish() would destroy conn and cut them off.
    dataWs.on('close', () => {
      if (state.visitorGotBytes && !wsStream.destroyed && !wsStream.readableEnded) return;
      finish();
    });
    wsStream.on('data', (chunk) => {
      if (state.finished) return;
      state.visitorGotBytes = true;
      if (!conn.write(chunk)) wsStream.pause();
    });
    wsStream.on('drain', () => {
      if (!state.finished) conn.resume();
    });
    wsStream.on('end', () => {
      if (state.finished || !state.visitorGotBytes) return;
      state.responseEnded = true;
      if (!conn.writableEnded) {
        try {
          conn.end();
        } catch {
          destroyQuietly(conn);
        }
      }
    });
    wsStream.on('close', finish);
    wsStream.on('error', finish);
    dataWs.on('error', finish);

    conn.on('data', (chunk) => {
      if (state.finished || wsStream.destroyed || wsStream.writableEnded) return;
      if (!wsStream.write(chunk)) conn.pause();
    });
    conn.on('drain', () => {
      if (!state.finished) wsStream.resume();
    });
    conn.on('error', finish);
    conn.on('close', finish);

    if (!wsStream.destroyed && wsStream.writable) {
      try {
        wsStream.write(buffered);
      } catch {
        finish();
      }
    } else {
      finish();
    }
  }

  function onPublicConnection(conn) {
    publicConns.add(conn);
    conn.setNoDelay(true);
    const bufs = [];
    let total = 0;
    let routed = false;

    conn.on('error', () => destroyQuietly(conn));
    conn.on('close', () => publicConns.delete(conn));
    conn.setTimeout(HEAD_WAIT_MS);
    conn.on('timeout', () => {
      if (routed) return;
      routed = true;
      connEnd(conn, html408());
    });

    const onData = (chunk) => {
      if (routed) return;
      // Binary prologue (a TLS ClientHello on the plain HTTP port, etc.) is
      // not something we can parse or answer; drop it without preamble.
      if (bufs.length === 0 && chunk.length > 0 && !isPlausibleHttpByte(chunk[0])) {
        conn.destroy();
        return;
      }
      bufs.push(chunk);
      total += chunk.length;
      if (total < 4) return;
      const acc = Buffer.concat(bufs);
      const sep = acc.indexOf('\r\n\r\n');
      if (sep !== -1 && sep + 4 > REQUEST_HEAD_MAX) {
        routed = true;
        connEnd(conn, errors.tooLarge());
        return;
      }
      if (sep === -1) {
        if (total > REQUEST_HEAD_MAX) {
          routed = true;
          connEnd(conn, errors.tooLarge());
        }
        return;
      }
      routed = true;
      conn.setTimeout(0);
      conn.removeAllListeners('timeout');
      conn.removeListener('data', onData);

      const parsed = parseRequestHead(acc);
      const host = parsed ? parsed.headers.get('host') : undefined;
      if (!parsed || !parsed.method || !host) {
        return connEnd(conn, errors.badRequest());
      }
      const hostName = stripHostPort(host);
      if (isInternalHost(hostName)) {
        routeInternal(conn, acc);
      } else {
        routePublic(conn, hostName, acc, parsed.method);
      }
    };
    conn.on('data', onData);
  }

  const netServer = net.createServer({ allowHalfOpen: true }, onPublicConnection);
  netServer.on('error', (err) => {
    logError(`public listener ${bindHost}:${port}: ${err.message}`);
    process.exitCode = 1;
    process.exit(1);
  });

  // -----------------------------------------------------------------------
  // Ask endpoint for Caddy on_demand_tls, reachable only on loopback.
  // -----------------------------------------------------------------------
  let askServer = null;
  if (askPort > 0) {
    askServer = http.createServer((req, res) => {
      let url = null;
      try {
        url = new URL(req.url, 'http://ask.invalid');
      } catch {
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        res.end('bad request');
        return;
      }
      if (url.pathname === '/_ask') {
        const sub = subdomainFromHost(url.searchParams.get('domain') ?? '', baseDomain);
        const live = typeof sub === 'string' && sub.length > 0 && registry.has(sub) && !registry.get(sub).dead;
        res.writeHead(live ? 200 : 404, { 'Content-Type': 'text/plain' });
        res.end(live ? 'OK' : 'NOT FOUND');
        logInfo(colorize(ansi.gray, `ask ${url.searchParams.get('domain') ?? ''}: ${live ? 'live' : 'dead'}`));
        return;
      }
      if (url.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`porthop server v${VERSION} ask endpoint\n`);
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('porthop: not found');
    });
    askServer.on('error', (err) => {
      logWarn(`ask endpoint on 127.0.0.1:${askPort} unavailable (${err.code ?? err.message})`);
    });
    askServer.listen(askPort, '127.0.0.1');
  }

  // -----------------------------------------------------------------------
  // Liveness sweep: control sockets are pinged every 20s; a socket that has
  // not ponged by the next sweep is terminated, which closes its tunnel.
  // -----------------------------------------------------------------------
  const pingTimer = setInterval(() => {
    for (const tunnel of registry.values()) {
      const c = tunnel.control;
      if (c.readyState === WebSocket.CLOSED || c.readyState === WebSocket.CLOSING) continue;
      if (!c.isAlive) {
        logWarn(`${tunnel.subdomain}: control socket missed pings, terminating`);
        terminateQuietly(c);
        continue;
      }
      c.isAlive = false;
      try {
        c.ping();
      } catch {
        /* raced with close */
      }
      for (const ws of tunnel.idle) {
        if (!ws.isAlive) continue; // its 'close' handler prunes the pool
        ws.isAlive = false;
        try {
          ws.ping();
        } catch {
          /* raced with close */
        }
      }
    }
  }, PING_INTERVAL_MS);
  pingTimer.unref();

  // -----------------------------------------------------------------------
  // Startup banner, signals, shutdown.
  // -----------------------------------------------------------------------
  netServer.listen(port, bindHost, () => {
    logInfo(colorize(ansi.bold, `porthop server v${VERSION}`));
    logInfo(`domain  ${colorize(ansi.cyan, domainRaw)} (scheme ${scheme})`);
    logInfo(`public  ${colorize(ansi.cyan, `${bindHost}:${port}`)}`);
    if (askServer) logInfo(`ask     ${colorize(ansi.cyan, `http://127.0.0.1:${askPort}/_ask`)}`);
    logInfo(colorize(ansi.gray, `pid ${process.pid}. Ctrl+C to shutdown`));
  });

  // A signal ends the process; stop() (tests, embedding) only closes this
  // server and leaves the process alone.
  function shutdown({ exitProcess = true } = {}) {
    if (shuttingDown) return;
    shuttingDown = true;
    logInfo(colorize(ansi.gray, `shutting down at ${hhmmss()} …`));
    clearInterval(pingTimer);
    process.removeListener('SIGHUP', reloadTokens);
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    store.unwatch();
    for (const tunnel of registry.values()) tunnel.destroy(); // deregisters + kills pools
    try {
      netServer.close();
    } catch {
      /* not listening */
    }
    if (askServer) {
      try {
        askServer.close();
      } catch {
        /* not listening */
      }
    }
    for (const conn of publicConns) destroyQuietly(conn);
    publicConns.clear();
    for (const socket of internalConns) destroyQuietly(socket);
    internalConns.clear();
    if (!exitProcess) return;
    // Event loop drains on its own; this is just insurance against stragglers.
    setTimeout(() => process.exit(0), 500).unref();
    // allow pending writes to flush before force-exit
    setTimeout(() => process.exit(0), 2500).unref();
  }

  function onSignal() {
    shutdown();
  }
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  return {
    stop: () => shutdown({ exitProcess: false }),
    registry,
  };
}

// The 408 page is rarely needed; built lazily to keep the hot path simple.
function html408() {
  return errors.timeout();
}

function isPlausibleHttpByte(b) {
  return (
    (b >= 0x41 && b <= 0x5a) || // uppercase methods (practically always)
    (b >= 0x61 && b <= 0x7a) || // lowercase methods
    b === 0x20 ||
    b === 0x09 ||
    b === 0x0a ||
    b === 0x0d ||
    b === 0x2f || // "GET /..."
    b === 0x2a // "*"
  );
}
