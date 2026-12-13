// porthop client: `porthop http <port>`
//
// Holds one WebSocket control channel (register/auth) plus a pool of idle
// data WebSockets. The server pipes public connections into pooled data
// sockets; on the first bytes the client dials 127.0.0.1:<port> and bridges
// the two. Survives disconnects with exponential backoff and re-registers
// the same subdomain.
import net from 'node:net';
import process from 'node:process';
import { createRequire } from 'node:module';
import { loadConfig } from './config.js';
import { Inspector } from './inspector.js';
import {
  VERSION,
  ansi,
  colorize,
  hhmmss,
  parsePort,
  parseRequestHead,
  parseResponseStatus,
  rewriteHostHeader,
  terminateQuietly,
} from './util.js';

const require = createRequire(import.meta.url);
const { WebSocket, createWebSocketStream } = require('ws');

const POOL_SIZE = 8; // idle data sockets kept warm against the server
const RECONNECT_BASE_MS = 1_000; // 1s, 2s, 4s … capped at 30s
const RECONNECT_MAX_MS = 30_000;
const UI_REFRESH_MS = 150; // banner redraw coalescing
const IDLE_REPLACE_COOLDOWN_MS = 500; // dampens replacement loops on breakage
const LOG_RESYNC_LIMIT = 400; // sanity cap for lines re-printed under the banner

export function runHttpTunnel(targetPortRaw, opts) {
  const targetPort = parsePort(targetPortRaw, 'local port');

  const cfg = loadConfig();
  if (!cfg.authtoken) {
    throw new TypeError('no authtoken stored. Run: porthop authtoken <TOKEN>');
  }
  if (!cfg.server) {
    throw new TypeError('no server configured. Run: porthop config set-server <host>');
  }

  return new Client(targetPort, opts, cfg).start();
}

class Client {
  constructor(targetPort, opts, cfg) {
    this.targetPort = targetPort;
    this.opts = opts;
    this.token = String(cfg.authtoken);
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
  }

  start() {
    const inspector = this.opts.inspect ? new Inspector(4040) : null;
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
    this.connect();
    return this;
  }

  // ----- control channel ---------------------------------------------------
  connect() {
    if (this.stopping) return;
    this.status = 'connecting';
    this.statusDetail = `${this.baseUrl}/_control`;
    ui.schedule();

    const ws = new WebSocket(`${this.baseUrl}/_control`, {
      headers: { Authorization: `Bearer ${this.token}` },
    });
    this.control = ws;

    ws.on('open', () => {
      this.sendJson(ws, { type: 'register', subdomain: this.subdomain, version: VERSION });
    });
    ws.on('message', (data, isBinary) => {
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
      this.statusDetail = err.message;
      if (err && err.message) ui.log(colorize(ansi.red, `control channel error: ${err.message}`));
    });
    ws.on('close', () => {
      if (this.stopping) return;
      this.control = null;
      this.scheduleReconnect();
    });
  }

  onRegistered(msg) {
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
    ui.log(
      wasRetrying && this.announced
        ? colorize(ansi.green, `reconnected: ${this.url}`)
        : colorize(ansi.bold, `tunnel ready: ${this.url}`),
    );
    this.announced = true;
    // Fill the idle pool.
    for (let i = 0; i < POOL_SIZE; i += 1) this.openDataSocket();
  }

  onRegisterError(msg) {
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

  stop() {
    if (this.stopping) return;
    this.stopping = true;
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
    ui.log(colorize(ansi.gray, 'stopped. Sockets closed, tunnel deregistered'));
    setTimeout(() => process.exit(0), 500).unref();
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
      headChunk: null,
      meta: null,
      t0: 0,
    };
    const url = `${this.baseUrl}/_data?tunnel=${encodeURIComponent(this.subdomain)}`;
    const ws = new WebSocket(url, {
      headers: { Authorization: `Bearer ${this.token}` },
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
      const stream = createWebSocketStream(ws);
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
    const meta = {
      time: hhmmss(),
      method: (parsed?.method ?? '?').slice(0, 16),
      path: parsed?.target ?? '?',
      status: null,
      duration: null,
      remote: (parsed?.headers.get('x-forwarded-for') ?? '').split(',')[0].trim() || '-',
    };
    entry.meta = meta;
    this.inspector?.push(meta);

    entry.headChunk = this.opts.hostHeader
      ? rewriteHostHeader(chunk, `localhost:${this.targetPort}`)
      : chunk;

    const local = net.connect({ host: '127.0.0.1', port: this.targetPort });
    entry.local = local;

    local.on('connect', () => {
      entry.dialOk = true;
      local.setNoDelay(true);
    });

    local.on('data', (responseChunk) => {
      if (meta.status == null) meta.status = parseResponseStatus(responseChunk);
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
      ui.log(colorize(ansi.yellow, entry.dialOk
        ? `local socket error: ${detail}`
        : `local service 127.0.0.1:${this.targetPort} refused (${detail})`));
      // Kill the data socket; the server answers a clean 502 to the visitor
      // if nothing had reached it yet.
      terminateQuietly(entry.ws);
      if (!local.destroyed) local.destroy();
    });

    try {
      this.writeLocal(entry, entry.headChunk);
    } catch {
      terminateQuietly(entry.ws);
    }
  }

  writeLocal(entry, chunk) {
    const local = entry.local;
    if (!local || local.destroyed) return terminateQuietly(entry.ws);
    if (local.writableEnded) return terminateQuietly(entry.ws);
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
    lines.push(
      `  forwarding  ${c.url ? colorize(ansi.cyan, c.url) : colorize(ansi.yellow, '(registering…)')} → localhost:${c.targetPort}`,
    );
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
