// porthop client: `porthop http <target>`
//
// Holds one WebSocket control channel (register/auth) plus a pool of idle
// data WebSockets. The server pipes public connections into pooled data
// sockets; on the first bytes the client dials the local target (localhost
// over IPv4 or IPv6, another host, or https) and bridges the two. Survives
// disconnects with exponential backoff and re-registers the same subdomain.
import net from 'node:net';
import tls from 'node:tls';
import process from 'node:process';
import { createRequire } from 'node:module';
import { copyToClipboard } from './clipboard.js';
import { loadConfig } from './config.js';
import { Inspector } from './inspector.js';
import {
  VERSION,
  ansi,
  colorize,
  hhmmss,
  parseRequestHead,
  parseResponseStatus,
  parseTarget,
  rewriteHostHeader,
  targetHostHeader,
  targetLabel,
  terminateQuietly,
  validateBasicAuth,
  parseAllowList,
  parseDuration,
} from './util.js';

const require = createRequire(import.meta.url);
const { WebSocket, createWebSocketStream } = require('ws');

const POOL_SIZE = 8; // idle data sockets kept warm against the server
const RECONNECT_BASE_MS = 1_000; // 1s, 2s, 4s … capped at 30s
const RECONNECT_MAX_MS = 30_000;
const UI_REFRESH_MS = 150; // banner redraw coalescing
const IDLE_REPLACE_COOLDOWN_MS = 500; // dampens replacement loops on breakage
const LOG_RESYNC_LIMIT = 400; // sanity cap for lines re-printed under the banner
const STREAM_HWM = 64 * 1024; // 64 KiB stream window reduces backpressure churn
const MAX_TIMEOUT_MS = 2_147_483_647; // Node setTimeout signed 32-bit cap (~24.85d)
// The server pings every 20s. Without a ping for this long the connection is
// dead even if TCP has not noticed (a laptop that slept, a changed network),
// and the client reconnects instead of showing "connected" forever.
// PORTHOP_HEARTBEAT_TIMEOUT_MS lets the tests shorten it.
const HEARTBEAT_TIMEOUT_MS = Number(process.env.PORTHOP_HEARTBEAT_TIMEOUT_MS) || 45_000;
const HEARTBEAT_CHECK_MS = Math.min(5_000, Math.max(100, Math.floor(HEARTBEAT_TIMEOUT_MS / 3)));

export function runHttpTunnel(targetRaw, opts) {
  const target = parseTarget(targetRaw);
  if (opts.basicAuth !== undefined) {
    const problem = validateBasicAuth(opts.basicAuth);
    if (problem) throw new TypeError(`--basic-auth ${problem}`);
  }
  if (opts.allowIp !== undefined) opts.allowIps = parseAllowList(opts.allowIp).entries;
  if (opts.ttl !== undefined) opts.ttlMs = parseDuration(opts.ttl);

  const cfg = loadConfig();
  if (!cfg.authtoken) {
    throw new TypeError('no authtoken stored. Run: porthop authtoken <TOKEN>');
  }
  if (!cfg.server) {
    throw new TypeError('no server configured. Run: porthop config set-server <host>');
  }

  return new Client(target, opts, cfg).start();
}

class Client {
  constructor(target, opts, cfg) {
    this.target = target;
    this.targetLabel = opts.targetLabel ?? targetLabel(target);
    this.rewrittenHost = opts.hostHeader ? targetHostHeader(target) : null;
    this.onStop = typeof opts.onStop === 'function' ? opts.onStop : null;
    this.opts = opts;
    this.token = String(cfg.authtoken);
    this.authHeaders = { Authorization: `Bearer ${this.token}` };
    this.scheme = opts.insecure ? 'ws' : 'wss';
    this.baseUrl = `${this.scheme}://${cfg.server}`;
    this.subdomain = opts.subdomain ?? undefined; // re-registered on reconnect
    this.control = null;
    this.epoch = 0;
    this.sockets = new Map(); // ws -> entry
    this.pendingOpens = 0;
    this.reconnectAttempt = 0;
    this.reconnectTimer = null;
    this.stopping = false;
    this.totalConns = 0;
    this.activeConns = 0;
    this.url = null;
    this.announced = false;
    this.status = 'connecting';
    this.statusDetail = '';
    this.lastReplaceAt = 0;
    this.serverHostLabel = String(cfg.server);
    this.inspector = null;
    this.heartbeat = null;
    this.lastSeen = 0;
    this.closesAt = opts.ttlMs ? Date.now() + opts.ttlMs : null;
  }

  start() {
    const inspector = this.opts.inspect
      ? new Inspector({ port: 4040, dial: () => this.dialLocal(), origin: () => this.url })
      : null;
    this.inspector = inspector;
    ui.client = this;
    ui.start();
    if (inspector) {
      inspector.start((url) => {
        if (url) ui.log(colorize(ansi.blue, `inspector ready: ${url}`));
        ui.schedule();
      });
    }
    this.sigHandler = () => this.stop();
    process.on('SIGINT', this.sigHandler);
    process.on('SIGTERM', this.sigHandler);
    if (this.closesAt) this.scheduleTtl();
    this.connect();
    return this;
  }

  scheduleTtl() {
    if (!this.closesAt || this.stopping) return;
    const remaining = this.closesAt - Date.now();
    if (remaining <= 0) {
      ui.log(colorize(ansi.gray, `time limit of --ttl ${this.opts.ttl} reached; closing the tunnel`));
      this.stop();
      return;
    }
    this.ttlTimer = setTimeout(() => this.scheduleTtl(), Math.min(remaining, MAX_TIMEOUT_MS));
  }

  // ----- control channel ---------------------------------------------------
  connect() {
    if (this.stopping) return;
    this.status = 'connecting';
    this.statusDetail = `${this.baseUrl}/_control`;
    ui.schedule();

    const ws = new WebSocket(`${this.baseUrl}/_control`, {
      headers: this.authHeaders,
      perMessageDeflate: false,
    });
    this.control = ws;

    ws.on('open', () => {
      this.lastSeen = Date.now();
      this.startHeartbeat(ws);
      const register = { type: 'register', subdomain: this.subdomain, version: VERSION };
      if (this.opts.basicAuth !== undefined) register.basicAuth = this.opts.basicAuth;
      if (this.opts.allowIps !== undefined) register.allowIps = this.opts.allowIps;
      this.sendJson(ws, register);
    });
    ws.on('ping', () => {
      this.lastSeen = Date.now();
    });
    ws.on('unexpected-response', (request, response) => this.onHandshakeRejected(ws, response));
    ws.on('message', (data, isBinary) => {
      this.lastSeen = Date.now();
      if (isBinary) return;
      let msg = null;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        msg = null;
      }
      if (!msg || typeof msg.type !== 'string') return;
      if (msg.type === 'registered') this.onRegistered(msg);
      else if (msg.type === 'need_more') this.openDataSocket();
      else if (msg.type === 'error') this.onRegisterError(msg);
    });
    ws.on('error', (err) => {
      if (ws.porthopHandled) return; // already explained
      this.statusDetail = err.message;
      if (err && err.message) ui.log(colorize(ansi.red, `control channel error: ${err.message}`));
    });
    ws.on('close', () => {
      this.stopHeartbeat();
      if (this.stopping) return;
      this.control = null;
      this.scheduleReconnect();
    });
  }

  startHeartbeat(ws) {
    this.stopHeartbeat();
    this.heartbeat = setInterval(() => {
      if (this.control !== ws || Date.now() - this.lastSeen <= HEARTBEAT_TIMEOUT_MS) return;
      ws.porthopHandled = true;
      this.statusDetail = 'the server stopped answering';
      ui.log(colorize(ansi.yellow, 'the server stopped answering (sleep or network change?); reconnecting'));
      terminateQuietly(ws);
    }, HEARTBEAT_CHECK_MS);
    this.heartbeat.unref();
  }

  stopHeartbeat() {
    if (this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
  }

  // The server answered the WebSocket handshake with a plain HTTP status.
  onHandshakeRejected(ws, response) {
    ws.porthopHandled = true;
    const status = response.statusCode;
    const plain = String(response.headers['content-type'] ?? '').startsWith('text/plain');
    let body = '';
    response.setEncoding('utf8');
    response.on('data', (chunk) => {
      if (body.length < 512) body += chunk;
    });
    response.on('error', () => {});
    response.on('end', () => {
      const detail = plain ? body.trim().split('\n')[0].slice(0, 160) : '';
      if (status === 401) {
        this.fatal(`the server rejected this auth key (HTTP 401). Get a key from the server's owner, then run: porthop authtoken <KEY> --server ${this.serverHostLabel}`);
      } else if (status >= 400 && status < 500 && ![408, 425, 429].includes(status)) {
        this.fatal(`${this.serverHostLabel} answered HTTP ${status}${detail ? ` (${detail})` : ''}; is it the base domain of a porthop server?`);
      } else {
        this.statusDetail = `server unavailable (HTTP ${status})`;
        ui.log(colorize(ansi.yellow, this.statusDetail));
      }
      terminateQuietly(ws);
    });
  }

  // Unrecoverable: say why and exit with status 1 instead of retrying forever.
  fatal(message) {
    if (this.stopping) return;
    ui.log(colorize(ansi.red, `error: ${message}`));
    this.stop({ exitCode: 1, quiet: true });
  }

  onRegistered(msg) {
    const features = Array.isArray(msg.features) ? msg.features : [];
    if (this.opts.basicAuth !== undefined && !features.includes('basic-auth')) {
      this.fatal('this server runs a porthop older than 1.1.0 and would ignore --basic-auth, leaving the tunnel public. Upgrade the server or drop --basic-auth.');
      return;
    }
    if (this.opts.allowIps !== undefined && !features.includes('allow-ip')) {
      this.fatal('this server runs a porthop older than 1.2.0 and would ignore --allow-ip, leaving the tunnel open to everyone. Upgrade the server or drop --allow-ip.');
      return;
    }
    const wasRetrying = this.reconnectAttempt > 0;
    this.reconnectAttempt = 0;
    this.epoch += 1;
    this.subdomain = typeof msg.subdomain === 'string' ? msg.subdomain : this.subdomain;
    this.url = typeof msg.url === 'string' ? msg.url : `${this.scheme}://${this.subdomain}.…`;
    this.status = 'connected';
    this.statusDetail = '';
    ui.schedule();

    // Drop leftovers from a previous epoch.
    for (const [ws, entry] of this.sockets.entries()) {
      if (entry.epoch !== this.epoch) {
        this.sockets.delete(ws);
        terminateQuietly(ws);
      }
    }
    this.pendingOpens = 0;

    // Without a terminal the banner is printed once, before registration, so
    // this line is the only place the URL appears: print it even when the
    // first attempts failed.
    if (wasRetrying && this.announced) {
      ui.log(colorize(ansi.green, `reconnected: ${this.url}`));
    } else if (!this.announced && ui.enabled && !this.opts.noCopy) {
      // In a terminal, put the address on the clipboard too.
      const url = this.url;
      void copyToClipboard(url).then((copied) => {
        ui.log(colorize(ansi.bold, `tunnel ready: ${url}`) + (copied ? colorize(ansi.gray, ' (copied to clipboard)') : ''));
      });
    } else {
      ui.log(colorize(ansi.bold, `tunnel ready: ${this.url}`));
    }
    this.announced = true;
    // Fill the idle pool.
    for (let i = 0; i < POOL_SIZE; i += 1) this.openDataSocket();
  }

  onRegisterError(msg) {
    // Servers before 1.1.0 send no retry flag; keep retrying for them.
    if (msg.retry === false) {
      this.fatal(`the server refused the tunnel: ${String(msg.message ?? 'unspecified')}`);
      return;
    }
    this.status = 'rejected';
    this.statusDetail = String(msg.message ?? 'unspecified');
    ui.log(colorize(ansi.yellow, `server rejected registration: ${this.statusDetail}`));
    ui.schedule();
    // The server closes the control socket; the backoff loop keeps the same subdomain.
  }

  sendJson(ws, obj) {
    try {
      ws.send(JSON.stringify(obj));
    } catch {
      /* closing */
    }
  }

  scheduleReconnect() {
    if (this.stopping) return;
    // The server already tore down its side when our control socket closed.
    for (const [ws] of this.sockets.entries()) terminateQuietly(ws);
    this.sockets.clear();
    this.pendingOpens = 0;
    if (this.reconnectTimer) return; // already scheduled

    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** this.reconnectAttempt);
    this.reconnectAttempt += 1;
    this.status = 'reconnecting';
    this.statusDetail = `attempt ${this.reconnectAttempt}: ${this.statusDetail || 'connection lost'}`;
    ui.log(colorize(ansi.yellow, `reconnecting in ${(delay / 1000).toFixed(1)}s (${this.statusDetail})`));
    ui.schedule();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    // Deliberately NOT unref'd: while a reconnect is scheduled this is the
    // process's only pending work and must keep the event loop alive.
  }

  stop({ exitCode = 0, quiet = false } = {}) {
    if (this.stopping) return;
    this.stopping = true;
    this.stopHeartbeat();
    clearTimeout(this.ttlTimer);
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    ui.close();
    const ws = this.control;
    this.control = null;
    if (ws) {
      try {
        ws.close(1000, 'client shutdown'); // server deregisters on 'close'
      } catch {
        terminateQuietly(ws);
      }
    }
    for (const [s] of this.sockets.entries()) terminateQuietly(s);
    this.sockets.clear();
    try {
      process.removeListener('SIGINT', this.sigHandler);
      process.removeListener('SIGTERM', this.sigHandler);
    } catch {
      /* not installed */
    }
    this.inspector?.stop();
    try {
      this.onStop?.();
    } catch {
      /* already closed */
    }
    if (!quiet) ui.log(colorize(ansi.gray, 'stopped. Sockets closed, tunnel deregistered'));
    process.exitCode = exitCode;
    setTimeout(() => process.exit(), 500).unref();
  }

  // A fresh connection to the local target. "localhost" tries IPv6 and IPv4,
  // so a dev server listening only on ::1 (Vite's default) works too.
  dialLocal() {
    const { host, port } = this.target;
    if (this.target.tls) {
      // Local services usually run with self-signed certificates.
      return tls.connect({
        host,
        port,
        autoSelectFamily: true,
        rejectUnauthorized: false,
        ALPNProtocols: ['http/1.1'],
        ...(net.isIP(host) ? {} : { servername: host }),
      });
    }
    return net.connect({ host, port, autoSelectFamily: true });
  }

  // ----- data socket pool --------------------------------------------------
  openDataSocket() {
    if (this.stopping || !this.subdomain) return;
    this.pendingOpens += 1;
    const epoch = this.epoch;
    const entry = {
      state: 'idle',
      epoch,
      opened: false,
      sawHead: false,
      dialOk: false,
      ws: null,
      stream: null,
      local: null,
      meta: null,
      t0: 0,
    };
    const url = `${this.baseUrl}/_data?tunnel=${encodeURIComponent(this.subdomain)}`;
    const ws = new WebSocket(url, {
      headers: this.authHeaders,
      perMessageDeflate: false,
    });
    entry.ws = ws;
    this.sockets.set(ws, entry);

    ws.on('open', () => {
      this.pendingOpens = Math.max(0, this.pendingOpens - 1);
      if (epoch !== this.epoch || this.stopping) return terminateQuietly(ws);
      entry.opened = true;
      ui.schedule();
      // From here on the stream owns all binary traffic; ws 'message'
      // events will no longer fire.
      const stream = createWebSocketStream(ws, { highWaterMark: STREAM_HWM });
      entry.stream = stream;
      stream.on('error', () => terminateQuietly(ws));
      stream.on('drain', () => {
        const local = entry.local;
        if (local && !local.destroyed && !local.readableEnded) local.resume();
      });
      stream.on('data', (chunk) => {
        if (epoch !== this.epoch) return;
        if (!entry.sawHead) {
          entry.sawHead = true;
          this.onVisitorHead(entry, chunk);
        } else {
          this.writeLocal(entry, chunk);
        }
      });
      stream.on('end', () => {
        // Server/visitor side closed the tunnel connection: FIN the local one.
        const local = entry.local;
        if (local && !local.writableEnded && !local.destroyed) {
          try {
            local.end();
          } catch {
            /* gone */
          }
        }
      });
      stream.on('close', () => {
        const local = entry.local;
        if (local && !local.destroyed) local.destroy();
      });
    });

    ws.on('error', () => {
      /* 'close' always follows; pool accounting happens there */
    });
    ws.on('close', () => this.onDataSocketClosed(entry));
  }

  // Consumed: the server pushed the visitor's request head into this socket.
  onVisitorHead(entry, chunk) {
    entry.state = 'used';
    entry.t0 = Date.now();
    this.totalConns += 1;
    this.activeConns += 1;
    ui.schedule();

    const parsed = parseRequestHead(chunk);
    const forwarded = parsed?.headers.get('x-forwarded-for');
    const remote = (forwarded ? forwarded.split(',').at(-1).trim() : '')
      || parsed?.headers.get('x-real-ip')
      || '-';
    const meta = {
      time: hhmmss(),
      method: (parsed?.method ?? '?').slice(0, 16),
      path: parsed?.target ?? '?',
      status: null,
      duration: null,
      remote,
    };
    entry.meta = meta;
    entry.record = this.inspector?.record({ remote: meta.remote }) ?? null;

    const headChunk = this.rewrittenHost
      ? rewriteHostHeader(chunk, this.rewrittenHost)
      : chunk;

    const local = this.dialLocal();
    entry.local = local;

    local.on(this.target.tls ? 'secureConnect' : 'connect', () => {
      entry.dialOk = true;
      local.setNoDelay(true);
    });

    local.on('data', (responseChunk) => {
      if (meta.status == null) meta.status = parseResponseStatus(responseChunk);
      entry.record?.response(responseChunk);
      const stream = entry.stream;
      if (!stream || stream.writableEnded || stream.destroyed) return;
      if (!stream.write(responseChunk)) local.pause();
    });

    local.on('end', () => {
      // Local half-close (Connection: close response already written):
      // close the data WebSocket so the server FINs the visitor.
      const stream = entry.stream;
      if (stream && !stream.writableEnded && !stream.destroyed) {
        try {
          stream.end();
        } catch {
          /* gone */
        }
      }
    });
    local.on('close', () => {
      entry.local = null;
    });
    local.on('error', (err) => {
      const detail = err.code ?? err.message;
      entry.record?.fail(entry.dialOk ? detail : `could not connect to ${this.targetLabel} (${detail})`);
      ui.log(colorize(ansi.yellow, entry.dialOk
        ? `local socket error: ${detail}`
        : `local service ${this.targetLabel} refused (${detail})`));
      // Kill the data socket; the server answers a clean 502 to the visitor
      // if nothing had reached it yet.
      terminateQuietly(entry.ws);
      if (!local.destroyed) local.destroy();
    });

    try {
      this.writeLocal(entry, headChunk);
    } catch {
      terminateQuietly(entry.ws);
    }
  }

  writeLocal(entry, chunk) {
    const local = entry.local;
    if (!local || local.destroyed) return terminateQuietly(entry.ws);
    if (local.writableEnded) return terminateQuietly(entry.ws);
    entry.record?.request(chunk);
    if (!local.write(chunk)) {
      const stream = entry.stream;
      if (stream && !stream.destroyed && !stream.readableEnded) stream.pause();
      local.once('drain', () => {
        const s = entry.stream;
        if (s && !s.destroyed && !s.readableEnded) s.resume();
      });
    }
  }

  onDataSocketClosed(entry) {
    const ws = entry.ws;
    if (ws && this.sockets.get(ws) !== entry) return;
    if (ws) this.sockets.delete(ws);
    if (!entry.opened) this.pendingOpens = Math.max(0, this.pendingOpens - 1);

    if (entry.state === 'used') {
      entry.state = 'done';
      entry.record?.end();
      const duration = entry.t0 ? Date.now() - entry.t0 : 0;
      if (entry.meta) entry.meta.duration = duration;
      this.activeConns = Math.max(0, this.activeConns - 1);
      const meta = entry.meta ?? { method: '?', path: '?', status: null, remote: '-' };
      ui.log(
        `${colorize(ansi.gray, `#${this.totalConns}`)} ${meta.remote} `
        + `${colorize(ansi.cyan, meta.method)} ${meta.path} → `
        + `${meta.status == null ? colorize(ansi.yellow, 'ERR') : colorize(ansi.green, String(meta.status))} `
        + `${duration}ms`,
      );
      ui.schedule();
      return;
    }

    // An idle socket died: keep the pool topped up while this session lives.
    if (entry.epoch !== this.epoch || this.stopping) return;
    const now = Date.now();
    if (now - this.lastReplaceAt < IDLE_REPLACE_COOLDOWN_MS) return;
    if (this.countIdle() + this.pendingOpens < POOL_SIZE) {
      this.lastReplaceAt = now;
      this.openDataSocket();
    }
  }

  countIdle() {
    let n = 0;
    for (const entry of this.sockets.values()) {
      if (entry.state === 'idle' && entry.opened) n += 1;
    }
    return n;
  }
}

// ---------------------------------------------------------------------------
// Terminal UI: banner redrawn in place, log lines appended beneath it.
// Every line the UI prints is tracked so a redraw can restore the exact
// screen: cursor up over (banner + pending log lines), rewrite banner, then
// replay the buffered log lines verbatim.
// ---------------------------------------------------------------------------
const ui = {
  client: null,
  enabled: process.stdout.isTTY === true && !process.env.NO_COLOR,
  bannerLines: 0,
  resyncLogs: [],
  timer: null,
  started: false,

  start() {
    this.started = true;
    this.draw();
  },

  schedule() {
    if (!this.enabled) return;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.draw();
    }, UI_REFRESH_MS);
    this.timer.unref?.();
  },

  draw() {
    if (!this.started || !this.client) return;
    const out = process.stdout;
    const lines = this.buildBanner();
    if (!this.enabled) {
      if (!this.bannerLines) {
        this.bannerLines = lines.length;
        out.write(`${lines.join('\n')}\n`);
      }
      return;
    }
    const resync = this.resyncLogs.splice(0, this.resyncLogs.length);
    const back = this.bannerLines + resync.length;
    let payload = '';
    if (back > 0) payload += `\x1b[${back}A`;
    payload += `${lines.map((l) => `\x1b[2K${l}`).join('\n')}\n`;
    for (const line of resync) payload += `\x1b[2K${line}\n`;
    out.write(payload);
    this.bannerLines = lines.length;
  },

  log(text) {
    const line = `${colorize(ansi.gray, hhmmss())} ${text}`;
    process.stdout.write(`${line}\n`);
    if (this.enabled) {
      this.resyncLogs.push(line);
      if (this.resyncLogs.length > LOG_RESYNC_LIMIT) this.resyncLogs.splice(0, this.resyncLogs.length - LOG_RESYNC_LIMIT);
    }
  },

  close() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  },

  buildBanner() {
    const c = this.client;
    const lines = [];
    lines.push(
      `${colorize(ansi.bold, 'porthop')} ${colorize(ansi.gray, `v${VERSION} · ${c.scheme}://${c.serverHostLabel}`)}`,
    );
    lines.push(`  status      ${statusText(c.status, c.statusDetail)}`);
    const guards = [c.opts.basicAuth !== undefined && 'password', c.opts.allowIps && 'IP allowlist'].filter(Boolean);
    const protection = guards.length ? colorize(ansi.gray, ` (${guards.join(', ')})`) : '';
    lines.push(
      `  forwarding  ${c.url ? link(c.url, colorize(ansi.cyan, c.url)) : colorize(ansi.yellow, '(registering…)')} → ${c.targetLabel}${protection}`,
    );
    if (c.closesAt) {
      lines.push(`  closes      ${colorize(ansi.gray, `at ${hhmmss(new Date(c.closesAt)).slice(0, 5)} (--ttl ${c.opts.ttl})`)}`);
    }
    if (c.inspector) {
      lines.push(
        `  inspector   ${c.inspector.url ? colorize(ansi.blue, c.inspector.url) : colorize(ansi.gray, 'starting…')}`,
      );
    }
    lines.push(
      `  connections ${colorize(ansi.bold, String(c.totalConns))} total ${colorize(ansi.gray, `· ${c.activeConns} active`)}`,
    );
    lines.push(colorize(ansi.gray, '  ───────────────────── Ctrl+C to stop'));
    return lines;
  },
};

// A clickable URL in terminals that support OSC 8 hyperlinks. Elsewhere the
// escape is left out; most terminals turn plain URLs into links anyway.
const HYPERLINKS = ui.enabled
  && process.env.TERM !== 'dumb'
  && (process.platform !== 'win32' || Boolean(process.env.WT_SESSION || process.env.TERM_PROGRAM));

function link(url, text) {
  return HYPERLINKS ? `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\` : text;
}

function statusText(status, detail) {
  const suffix = detail ? colorize(ansi.gray, ` (${detail})`) : '';
  switch (status) {
    case 'connected':
      return colorize(ansi.green, 'connected') + suffix;
    case 'connecting':
      return colorize(ansi.yellow, 'connecting…') + suffix;
    case 'reconnecting':
      return colorize(ansi.yellow, 'reconnecting') + suffix;
    case 'rejected':
      return colorize(ansi.red, 'rejected') + suffix;
    default:
      return colorize(ansi.gray, String(status ?? '')) + suffix;
  }
}
