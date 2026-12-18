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
  inspectRequestHead,
  buildForwardHead,
  headerValue,
  BodyFramer,
  validateBasicAuth,
  hashSecret,
  basicAuthMatches,
  parseAllowList,
  visitorAddress,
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
import { PAGE_HEADERS, landingPage, pages } from './pages.js';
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
const MAX_POOL_PER_TUNNEL = 64; // caps idle data sockets per tunnel
const MAX_TAKE_TRIES = 8; // stale pooled sockets skipped before giving up
const TAKEOVER_PROBE_MS = 2_500; // how long a previous session gets to answer a ping
const UPGRADE_HOLD_MAX = 64 * 1024; // visitor bytes held until an upgrade is answered
const STREAM_HWM = 64 * 1024; // 64 KiB stream window reduces backpressure churn
const END_GRACE_MS = 10_000; // a refused visitor connection is dropped after this
// Advertised to clients so they can refuse options an older server would
// silently ignore (an unprotected tunnel when --basic-auth was asked for).
const FEATURES = ['basic-auth', 'allow-ip', 'takeover', 'error-codes'];
const STATUS_TEXT = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  408: 'Request Timeout',
  426: 'Upgrade Required',
  429: 'Too Many Requests',
};
const LF = 0x0a;
const CRLF2 = Buffer.from('\r\n\r\n');
const NEED_MORE_MSG = '{"type":"need_more"}';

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
  constructor({ subdomain, token, name, control, basicAuthHash = null, allowList = null }) {
    this.subdomain = subdomain;
    this.token = token;
    this.name = name;
    this.control = control;
    this.basicAuthHash = basicAuthHash;
    this.allowList = allowList;
    this.idle = []; // pooled data WebSockets
    this.waiters = new Set(); // public connections waiting for a pool socket
    this.bucket = new TokenBucket();
    this.createdAt = Date.now();
    this.dead = false;
  }

  poolPush(ws) {
    ws._pooled = true;
    this.idle.push(ws);
    this.serveWaiters();
  }

  poolTake() {
    const ws = this.idle.pop() ?? null;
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

  const registry = new Map(); // subdomain -> Tunnel
  const publicConns = new Set();
  const internalConns = new Set();
  let shuttingDown = false;

  const store = new TokenStore(tokensPath, cliTokens);
  // Every reload (file watcher, SIGHUP, an unknown key that made the store
  // look again) closes the tunnels of keys that are gone.
  store.onChange(closeRevokedTunnels);
  store.watch(opts.tokensWatchIntervalMs ?? 2000);
  const reloadTokens = () => store.reload();
  try {
    process.on('SIGHUP', reloadTokens);
  } catch {
    /* platforms without SIGHUP */
  }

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

  function sendWsText(ws, text) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(text);
      } catch {
        /* the close handler cleans up */
      }
    }
  }

  function sendWsJson(ws, obj) {
    sendWsText(ws, JSON.stringify(obj));
  }

  // Answers a visitor connection with a complete error response. Whatever the
  // visitor still sends is read and dropped, so its FIN arrives and the
  // half-open socket closes; a peer that never closes is cut off later.
  function connEnd(conn, buf) {
    if (conn?._porthopHeadOnly && Buffer.isBuffer(buf)) {
      const separator = buf.indexOf(CRLF2);
      if (separator !== -1) buf = buf.subarray(0, separator + 4);
    }
    if (conn && !conn.destroyed && !conn.writableEnded) {
      try {
        conn.removeAllListeners('data');
        conn.resume();
        conn.end(buf);
        const timer = setTimeout(() => destroyQuietly(conn), END_GRACE_MS).unref();
        conn.once('close', () => clearTimeout(timer));
        return;
      } catch {
        /* fall through */
      }
    }
    destroyQuietly(conn);
  }

  // retry tells the client whether trying again can help (a subdomain still
  // held by a dying session) or not (a subdomain the key may never use).
  function rejectRegister(ws, message, { code = 'rejected', retry = false } = {}) {
    sendWsJson(ws, { type: 'error', message, code, retry });
    closeQuietly(ws, 1008, message.slice(0, 120));
  }

  // Resolves true when ws answers a ping within ms.
  function probeControl(ws, ms) {
    return new Promise((resolve) => {
      if (ws.readyState !== WebSocket.OPEN) {
        resolve(false);
        return;
      }
      let timer = null;
      const done = (alive) => {
        clearTimeout(timer);
        ws.off('pong', onPong);
        ws.off('close', onClose);
        resolve(alive);
      };
      const onPong = () => done(true);
      const onClose = () => done(false);
      timer = setTimeout(() => done(false), ms);
      timer.unref();
      ws.on('pong', onPong);
      ws.on('close', onClose);
      try {
        ws.ping();
      } catch {
        done(false);
      }
    });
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
      if (!store.find(tunnel.token, { reload: false })) destroyTunnel(tunnel);
    }
  }

  const adminPassword = opts.adminPassword ?? process.env.PORTHOP_ADMIN_PASSWORD;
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
      // One registration per socket, including one still being decided.
      if (ws.tunnel || ws.registering) return terminateQuietly(ws);
      if (msg.type !== 'register') {
        return rejectRegister(ws, 'unknown message; expected register', { code: 'protocol' });
      }
      ws.registering = true;
      handleRegister(ws, msg);
    });
  }

  function handleRegister(ws, msg) {
    const entry = ws.tokenEntry;
    if (!entry) return closeQuietly(ws, 1008, 'unauthenticated');
    if (ws.readyState !== WebSocket.OPEN) return undefined;

    let basicAuthHash = null;
    if (msg.basicAuth !== undefined) {
      const problem = validateBasicAuth(msg.basicAuth);
      if (problem) return rejectRegister(ws, `--basic-auth ${problem}`, { code: 'invalid_basic_auth' });
      basicAuthHash = hashSecret(msg.basicAuth);
    }
    let allowList = null;
    if (msg.allowIps !== undefined) {
      try {
        if (!Array.isArray(msg.allowIps) || !msg.allowIps.every((entry) => typeof entry === 'string')) {
          throw new TypeError('--allow-ip must be a list of addresses');
        }
        allowList = parseAllowList(msg.allowIps);
      } catch (error) {
        return rejectRegister(ws, error.message, { code: 'invalid_allow_ip' });
      }
    }

    let subdomain = typeof msg.subdomain === 'string' ? msg.subdomain.toLowerCase().trim() : undefined;
    if (subdomain === '') subdomain = undefined;
    if (subdomain === undefined) subdomain = entry.subdomain;

    if (subdomain !== undefined) {
      if (!SUBDOMAIN_RE.test(subdomain)) {
        return rejectRegister(
          ws,
          `invalid subdomain "${subdomain}": use 3-32 characters from a-z, 0-9 and -`,
          { code: 'invalid_subdomain' },
        );
      }
      if (RESERVED_SUBDOMAINS.has(subdomain)) {
        return rejectRegister(ws, `subdomain "${subdomain}" is reserved`, { code: 'reserved' });
      }
      if (store.isReservedForOtherToken(ws.token, subdomain)) {
        return rejectRegister(ws, `subdomain "${subdomain}" is reserved for another key`, { code: 'reserved' });
      }
      if (entry.allowed_subdomains && !entry.allowed_subdomains.includes(subdomain) && subdomain !== entry.subdomain) {
        return rejectRegister(ws, `subdomain "${subdomain}" is not allowed for your key`, { code: 'not_allowed' });
      }
      const existing = registry.get(subdomain);
      if (existing) {
        if (!tokensMatch(existing.token, ws.token)) {
          return rejectRegister(ws, `subdomain "${subdomain}" is already in use`, { code: 'in_use', retry: true });
        }
        return takeOver(ws, msg, existing);
      }
    }
    if (countTunnelsFor(ws.token) >= MAX_TUNNELS_PER_TOKEN) {
      return rejectRegister(
        ws,
        `key limit reached (max ${MAX_TUNNELS_PER_TOKEN} simultaneous tunnels)`,
        { code: 'limit', retry: true },
      );
    }

    if (subdomain === undefined) {
      // Tokens with an allow-list pick a free one from it; otherwise random.
      const wanted = entry.allowed_subdomains && entry.allowed_subdomains.length > 0
        ? entry.allowed_subdomains.filter((s) =>
          !registry.has(s) && !store.isReservedForOtherToken(ws.token, s),
        )
        : null;
      if (wanted && wanted.length === 0) {
        return rejectRegister(
          ws,
          'every subdomain allowed for your key is currently in use',
          { code: 'in_use', retry: true },
        );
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
      return rejectRegister(ws, 'could not assign a free subdomain, try again', { code: 'no_free_subdomain', retry: true });
    }

    const tunnel = new Tunnel({ subdomain, token: ws.token, name: entry.name, control: ws, basicAuthHash, allowList });
    ws.tunnel = tunnel;
    ws.registering = false;
    registry.set(subdomain, tunnel);

    const url = `${scheme}://${subdomain}.${domainRaw}`;
    sendWsJson(ws, { type: 'registered', url, subdomain, server: VERSION, features: FEATURES });
    const protection = [basicAuthHash && 'basic auth', allowList && 'an IP allowlist'].filter(Boolean).join(' and ');
    logInfo(`${colorize(ansi.cyan, subdomain)}: tunnel registered (${entry.name})${protection ? ` with ${protection}` : ''} -> ${colorize(ansi.bold, url)}`);
    return undefined;
  }

  // The same key asks for a subdomain it already holds. Usually that is the
  // same client after a sleep or a network change, whose old connection died
  // without a close and would otherwise block the name for up to 40 seconds.
  // A previous session that still answers a ping keeps it.
  function takeOver(ws, msg, existing) {
    const busy = () => rejectRegister(
      ws,
      `subdomain "${existing.subdomain}" is already served by another running client with this key`,
      { code: 'in_use_by_key', retry: false },
    );
    if (ws.takeoverTried) return busy();
    ws.takeoverTried = true;
    void probeControl(existing.control, TAKEOVER_PROBE_MS).then((alive) => {
      if (ws.readyState !== WebSocket.OPEN || ws.tunnel) return;
      if (registry.get(existing.subdomain) === existing) {
        if (alive) {
          busy();
          return;
        }
        logInfo(`${colorize(ansi.cyan, existing.subdomain)}: previous session stopped answering; handing over to the new one`);
        destroyTunnel(existing);
      }
      handleRegister(ws, msg);
    });
    return undefined;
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
  const wss = new WebSocketServer({ noServer: true, clientTracking: false, perMessageDeflate: false });
  const landingBody = Buffer.from(landingPage(domainRaw));
  const pageNotFoundBody = Buffer.from(pages.pageNotFound());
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
        res.writeHead(404, { ...PAGE_HEADERS, 'Content-Length': pageNotFoundBody.length });
        res.end(pageNotFoundBody);
        return;
      }
      void adminPanel.handle(req, res, pathname).catch(() => {
        if (!res.headersSent) adminPanel.sendJson(res, 500, { error: 'internal error' });
        else res.destroy();
      });
      return;
    }
    if (pathname === '/_health') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(`porthop server v${VERSION} ${process.env.PORTHOP_REVISION || 'dev'}\n`);
      return;
    }
    if (pathname === '/') {
      res.writeHead(200, { ...PAGE_HEADERS, 'Content-Length': landingBody.length });
      res.end(landingBody);
      return;
    }
    if (pathname === CONTROL_PATH || pathname === DATA_PATH) {
      res.writeHead(426, { Upgrade: 'websocket', 'Content-Type': 'text/plain' });
      res.end('porthop: WebSocket upgrade required\n');
      return;
    }
    res.writeHead(404, { ...PAGE_HEADERS, 'Content-Length': pageNotFoundBody.length });
    res.end(pageNotFoundBody);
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
      if (tunnel.idle.length >= MAX_POOL_PER_TUNNEL) {
        return rejectPlain(socket, 429, 'porthop: tunnel socket pool is full');
      }
      wss.handleUpgrade(req, socket, head, (ws) => setupDataSocket(tunnel, ws));
      return;
    }
    rejectPlain(socket, 404, 'porthop: not found');
  });

  function rejectPlain(socket, status, text) {
    try {
      socket.write(
        `HTTP/1.1 ${status} ${STATUS_TEXT[status]}\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`,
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

  function routePublic(conn, host, buffered, info) {
    conn._porthopHeadOnly = info.method === 'HEAD';
    const sub = subdomainFromHost(host, baseDomain);
    if (sub === undefined || sub === null || sub === '') {
      return connEnd(conn, errors.notFound(host));
    }
    const tunnel = registry.get(sub);
    if (!tunnel || tunnel.dead) {
      return connEnd(conn, errors.notFound(host));
    }
    if (tunnel.allowList && !tunnel.allowList.allows(visitorAddress(conn.remoteAddress, (name) => headerValue(info, name)))) {
      return connEnd(conn, errors.forbidden());
    }
    if (tunnel.basicAuthHash && !basicAuthMatches(headerValue(info, 'authorization'), tunnel.basicAuthHash)) {
      return connEnd(conn, errors.authRequired());
    }
    if (!tunnel.bucket.take()) {
      return connEnd(conn, errors.tooMany());
    }
    const request = {
      info,
      head: buildForwardHead(info, { stripAuthorization: Boolean(tunnel.basicAuthHash) }),
      rest: buffered.subarray(info.headLength),
    };
    return acquireAndProxy(conn, tunnel, request, MAX_TAKE_TRIES);
  }

  function acquireAndProxy(conn, tunnel, request, triesLeft) {
    const dataWs = tunnel.poolTake();
    if (!dataWs) {
      return waitForIdle(conn, tunnel, request, triesLeft);
    }
    if (dataWs.readyState !== WebSocket.OPEN) {
      // Stale pooled socket: prune and retry with the next one.
      terminateQuietly(dataWs);
      if (triesLeft > 0) return acquireAndProxy(conn, tunnel, request, triesLeft - 1);
      return connEnd(conn, errors.unavailable());
    }
    sendWsText(tunnel.control, NEED_MORE_MSG);
    return startProxy(conn, tunnel, dataWs, request);
  }

  // Visitor arrived on an empty pool: give the client up to 3s to deliver a
  // fresh data socket, otherwise answer 503. The visitor socket stays paused
  // meanwhile, so body bytes wait in the kernel instead of being dropped.
  function waitForIdle(conn, tunnel, request, triesLeft) {
    let settled = false;
    const waiter = {
      notify: null,
    };
    const onVisitorClose = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      tunnel.waiters.delete(waiter);
    };
    const timer = setTimeout(() => settle(null), WAIT_FOR_IDLE_MS);
    const settle = (ws) => {
      if (settled) return undefined;
      settled = true;
      clearTimeout(timer);
      conn.off('close', onVisitorClose);
      tunnel.waiters.delete(waiter);
      if (conn.destroyed || conn.writableEnded) {
        if (ws) {
          if (ws.readyState === WebSocket.OPEN && !tunnel.dead) tunnel.poolPush(ws);
          else terminateQuietly(ws);
        }
        return undefined;
      }
      if (!ws) {
        return connEnd(conn, tunnel.dead ? errors.sessionEnded() : errors.unavailable());
      }
      if (ws.readyState !== WebSocket.OPEN) {
        // Raced with a dying socket: retry the acquire loop instead of
        // answering 503 for a transient miss.
        if (triesLeft > 0) return acquireAndProxy(conn, tunnel, request, triesLeft - 1);
        return connEnd(conn, errors.unavailable());
      }
      sendWsText(tunnel.control, NEED_MORE_MSG);
      return startProxy(conn, tunnel, ws, request);
    };
    waiter.notify = settle;
    conn.once('close', onVisitorClose);
    tunnel.waiters.add(waiter);
  }

  // Pumps one request into one data socket and its response back.
  //
  // Visitor bytes after the head go through `phase`:
  //   body    the request's own body, counted by a BodyFramer
  //   await   an upgrade request: bytes are held until the response shows
  //           whether the local service switched protocols
  //   opaque  an upgraded connection (WebSocket, CONNECT): everything flows
  //   done    the request is complete. Anything more is a further request,
  //           which is dropped: the connection ends with this response, so
  //           a proxy that reuses connections sends it on a new one, routed
  //           by its own Host.
  function startProxy(conn, tunnel, dataWs, request) {
    const { info } = request;
    const state = { visitorGotBytes: false, responseEnded: false, finished: false };
    const framer = new BodyFramer(info.bodyMode, info.contentLength);
    let phase = info.upgrade ? 'await' : 'body';
    if (phase === 'body' && framer.done) phase = 'done';
    const held = [];
    let heldBytes = 0;
    let statusProbe = info.upgrade ? Buffer.alloc(0) : null;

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
    //  * the request head is pushed first, then the body as it arrives,
    //  * visitor FIN ("end") is NOT forwarded. HTTP message ends are
    //    in-band, and a half-closed request must not break the response,
    //  * local FIN (data socket read ends) flushes remaining bytes and ends
    //    the visitor, but only after bytes had reached the visitor,
    //  * abrupt close/error on either side destroys everything (no leaks).
    const wsStream = createWebSocketStream(dataWs, { highWaterMark: STREAM_HWM });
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

    const toVisitor = (chunk) => {
      state.visitorGotBytes = true;
      if (!conn.write(chunk)) wsStream.pause();
    };
    // Visitor reads stay paused while the tunnel's write buffer is full.
    let tunnelBlocked = false;
    const wantVisitorBytes = () => !state.finished
      && !tunnelBlocked
      && !(phase === 'await' && heldBytes >= UPGRADE_HOLD_MAX);

    wsStream.on('data', (chunk) => {
      if (state.finished) return;
      if (statusProbe) {
        // Enough of the status line to tell 101 from anything else.
        statusProbe = Buffer.concat([statusProbe, chunk]);
        if (statusProbe.length < 13 && !statusProbe.includes(LF)) return;
        const probe = statusProbe;
        statusProbe = null;
        settleUpgrade(/^HTTP\/1\.[01] 101\D/.test(probe.latin1Slice(0, 13)));
        toVisitor(probe);
        return;
      }
      toVisitor(chunk);
    });
    wsStream.on('drain', () => {
      tunnelBlocked = false;
      if (wantVisitorBytes()) conn.resume();
    });
    wsStream.on('end', () => {
      if (statusProbe?.length) {
        const probe = statusProbe;
        statusProbe = null;
        settleUpgrade(false);
        toVisitor(probe);
      }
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

    const toTunnel = (chunk) => {
      if (wsStream.destroyed || wsStream.writableEnded) return;
      if (!wsStream.write(chunk)) {
        tunnelBlocked = true;
        conn.pause();
      }
    };
    const fromVisitor = (chunk) => {
      if (state.finished) return;
      if (phase === 'opaque') {
        toTunnel(chunk);
        return;
      }
      if (phase === 'await') {
        held.push(chunk);
        heldBytes += chunk.length;
        if (heldBytes >= UPGRADE_HOLD_MAX) conn.pause();
        return;
      }
      if (phase === 'body') {
        const n = framer.consume(chunk);
        if (n > 0) toTunnel(n === chunk.length ? chunk : chunk.subarray(0, n));
        if (framer.done) phase = 'done';
      }
      // phase 'done': dropped (see above).
    };
    // The local service answered an upgrade request: on 101 the connection
    // becomes opaque; otherwise the request was an ordinary one after all.
    function settleUpgrade(upgraded) {
      if (phase !== 'await') return;
      if (upgraded) {
        phase = 'opaque';
      } else {
        phase = framer.done ? 'done' : 'body';
      }
      const pending = held.splice(0);
      heldBytes = 0;
      for (const chunk of pending) fromVisitor(chunk);
      if (wantVisitorBytes()) conn.resume();
    }

    conn.on('data', fromVisitor);
    conn.on('drain', () => {
      if (!state.finished) wsStream.resume();
    });
    conn.on('error', finish);
    conn.on('close', finish);

    if (wsStream.destroyed || !wsStream.writable) {
      finish();
      return;
    }
    try {
      if (!wsStream.write(request.head)) tunnelBlocked = true;
    } catch {
      finish();
      return;
    }
    if (request.rest.length > 0) fromVisitor(request.rest);
    if (wantVisitorBytes()) conn.resume();
  }

  function onPublicConnection(conn) {
    publicConns.add(conn);
    conn.setNoDelay(true);
    let bufs = null;
    let tail = null;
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

    const routeBuffered = (acc) => {
      routed = true;
      conn.setTimeout(0);
      conn.removeAllListeners('timeout');
      conn.removeListener('data', onData);
      // Further bytes wait until the connection has somewhere to go.
      conn.pause();

      const info = inspectRequestHead(acc);
      if (!info?.ok) {
        connEnd(conn, errors.badRequest());
        return;
      }
      const hostName = stripHostPort(info.host);
      if (isInternalHost(hostName)) {
        routeInternal(conn, acc);
      } else {
        routePublic(conn, hostName, acc, info);
      }
    };

    const onData = (chunk) => {
      if (routed) return;
      // Binary prologue (a TLS ClientHello on the plain HTTP port, etc.) is
      // not something we can parse or answer; drop it without preamble.
      if (total === 0 && chunk.length > 0 && !isPlausibleHttpByte(chunk[0])) {
        conn.destroy();
        return;
      }
      // Fast path: the full request head arrived in the first packet (zero copy).
      if (bufs === null) {
        total = chunk.length;
        const sep = total >= 4 ? chunk.indexOf(CRLF2) : -1;
        if (sep !== -1) {
          if (sep + 4 > REQUEST_HEAD_MAX) {
            routed = true;
            connEnd(conn, errors.tooLarge());
            return;
          }
          routeBuffered(chunk);
          return;
        }
        if (total > REQUEST_HEAD_MAX) {
          routed = true;
          connEnd(conn, errors.tooLarge());
          return;
        }
        bufs = [chunk];
        tail = total > 3 ? chunk.subarray(total - 3) : chunk;
        return;
      }

      // Fragmented head: scan only the new chunk and 3-byte seam, concat once.
      const prevLen = total;
      bufs.push(chunk);
      total += chunk.length;

      let sep = -1;
      if (tail.length > 0 && chunk.length > 0) {
        const seam = Buffer.concat([tail, chunk.length > 3 ? chunk.subarray(0, 3) : chunk]);
        const seamIdx = seam.indexOf(CRLF2);
        if (seamIdx !== -1) sep = prevLen - tail.length + seamIdx;
      }
      if (sep === -1 && chunk.length >= 4) {
        const inChunk = chunk.indexOf(CRLF2);
        if (inChunk !== -1) sep = prevLen + inChunk;
      }

      if (sep !== -1) {
        if (sep + 4 > REQUEST_HEAD_MAX) {
          routed = true;
          connEnd(conn, errors.tooLarge());
          return;
        }
        const acc = Buffer.concat(bufs, total);
        bufs = null;
        tail = null;
        routeBuffered(acc);
        return;
      }
      if (total > REQUEST_HEAD_MAX) {
        routed = true;
        connEnd(conn, errors.tooLarge());
        return;
      }
      tail = chunk.length >= 3 ? chunk.subarray(chunk.length - 3) : Buffer.concat([tail, chunk]).subarray(-3);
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
      // An idle socket that missed its pong is dead even if TCP has not
      // noticed (NAT timeout, network change): a visitor handed to it would
      // hang. Drop it and ask the client for a replacement.
      let pruned = 0;
      for (const ws of [...tunnel.idle]) {
        if (!ws.isAlive) {
          tunnel.poolRemove(ws);
          terminateQuietly(ws);
          pruned += 1;
          continue;
        }
        ws.isAlive = false;
        try {
          ws.ping();
        } catch {
          /* raced with close */
        }
      }
      for (let i = 0; i < pruned; i += 1) sendWsText(c, NEED_MORE_MSG);
    }
  }, opts.pingIntervalMs ?? PING_INTERVAL_MS);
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
