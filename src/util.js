import crypto from 'node:crypto';
import net from 'node:net';
import process from 'node:process';
import { escapeHtml, pages, rawPageResponse } from './pages.js';

export { escapeHtml };

export const VERSION = '1.2.0';
export const RESERVED_SUBDOMAINS = new Set(['www', 'api', 'porthop', 'admin']);
export const SUBDOMAIN_RE = /^[a-z0-9-]{3,32}$/;

// ---------------------------------------------------------------------------
// ANSI helpers (no chalk). Color is disabled automatically for pipes/files.
// ---------------------------------------------------------------------------
const ESC = '\x1b';
export const ansi = {
  reset: `${ESC}[0m`,
  bold: `${ESC}[1m`,
  dim: `${ESC}[2m`,
  red: `${ESC}[31m`,
  green: `${ESC}[32m`,
  yellow: `${ESC}[33m`,
  blue: `${ESC}[34m`,
  magenta: `${ESC}[35m`,
  cyan: `${ESC}[36m`,
  gray: `${ESC}[90m`,
};

let colorsEnabled = process.stdout.isTTY === true && !process.env.NO_COLOR;

export function setColorEnabled(v) {
  colorsEnabled = v === true;
}

export function colorize(code, text) {
  return colorsEnabled ? `${code}${text}${ansi.reset}` : String(text);
}

export function hhmmss(d = new Date()) {
  return d.toTimeString().slice(0, 8);
}

export function fmtDuration(ms) {
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return s > 0 ? `${m}m${s}s` : `${m}m`;
}

// ---------------------------------------------------------------------------
// Console logging with a timestamp. Everything goes through here so server
// and client log lines look uniform.
// ---------------------------------------------------------------------------
export function logLine(msg, stream = process.stdout) {
  stream.write(`${colorize(ansi.gray, hhmmss())} ${msg}\n`);
}

export function logInfo(msg) {
  logLine(msg);
}

export function logWarn(msg) {
  logLine(colorize(ansi.yellow, `warning: ${msg}`), process.stderr);
}

export function logError(msg) {
  logLine(colorize(ansi.red, `error: ${msg}`), process.stderr);
}

// ---------------------------------------------------------------------------
// Ports and config value validation.
// ---------------------------------------------------------------------------
export function parsePort(value, label = 'port') {
  const text = String(value);
  const n = Number(text);
  if (!/^\d+$/.test(text) || !Number.isInteger(n) || n < 1 || n > 65_535) {
    throw new TypeError(`${label} must be an integer between 1 and 65535`);
  }
  return n;
}

// What `porthop http <target>` forwards to: a bare port (on localhost, IPv4
// or IPv6), host:port, or an http:// or https:// URL without a path.
export function parseTarget(input) {
  const text = String(input ?? '').trim();
  if (/^\d+$/.test(text)) return { host: 'localhost', port: parsePort(text, 'local port'), tls: false };
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`);
  } catch {
    throw new TypeError(`"${text}" is not a port, host:port or http(s) URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new TypeError(`"${text}": only http:// and https:// targets are supported`);
  }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash || !url.hostname) {
    throw new TypeError(`"${text}" must be just a host and a port, without a path`);
  }
  const tls = url.protocol === 'https:';
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
  const port = url.port ? Number(url.port) : tls ? 443 : 80;
  return { host, port, tls };
}

function bracketed(host) {
  return net.isIPv6(host) ? `[${host}]` : host;
}

export function targetLabel(target) {
  return `${target.tls ? 'https://' : ''}${bracketed(target.host)}:${target.port}`;
}

// The Host value for --host-header rewrite.
export function targetHostHeader(target) {
  const defaultPort = target.tls ? 443 : 80;
  return target.port === defaultPort ? bracketed(target.host) : `${bracketed(target.host)}:${target.port}`;
}

// 0 is allowed where a port can legitimately be disabled (--ask-port 0).
export function parsePortOrZero(value, label = 'port') {
  const text = String(value);
  const n = Number(text);
  if (!/^\d+$/.test(text) || !Number.isInteger(n) || n < 0 || n > 65_535) {
    throw new TypeError(`${label} must be 0 or an integer between 1 and 65535`);
  }
  return n;
}

// ---------------------------------------------------------------------------
// HTTP head parsing. Works on raw bytes so it can be applied uniformly to the
// first buffered chunk of a proxied connection and on the client side.
// ---------------------------------------------------------------------------
const CRLF2 = Buffer.from('\r\n\r\n');

export function parseRequestHead(buf) {
  const sep = buf.indexOf(CRLF2);
  if (sep === -1) return null;
  const headText = buf.latin1Slice(0, sep);
  const lineEnd = headText.indexOf('\r\n');
  const firstLine = lineEnd === -1 ? headText : headText.slice(0, lineEnd);
  const firstLineSp = firstLine.indexOf(' ');
  const reqLine = firstLineSp === -1 ? [firstLine, '', ''] : [
    firstLine.slice(0, firstLineSp),
    firstLine.slice(firstLineSp + 1).replace(/ HTTP\/[0-9.]+$/, ''),
    (firstLine.match(/ HTTP\/([0-9.]+)$/) || [])[1] || '',
  ];
  const headers = new Map();
  if (lineEnd !== -1) {
    for (const line of headText.slice(lineEnd + 2).split('\r\n')) {
      const i = line.indexOf(':');
      if (i > 0) headers.set(line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim());
    }
  }
  return { method: reqLine[0], target: reqLine[1], version: reqLine[2], headers };
}

export function parseResponseStatus(buf) {
  const text = buf.latin1Slice(0, Math.min(buf.length, 64));
  const m = text.match(/^HTTP\/\d\.\d\s+(\d{3})/);
  return m ? Number(m[1]) : null;
}

// ---------------------------------------------------------------------------
// Strict request-head inspection for the public side. The server hands each
// public connection to one tunnel socket for exactly one request, so it must
// agree with the local service on where that request ends: anything
// ambiguous (two Host headers, Content-Length next to Transfer-Encoding,
// stray line endings) is refused with 400 instead of guessed.
// ---------------------------------------------------------------------------
const TOKEN_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const REQUEST_LINE_RE = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+) (\S+) HTTP\/1\.([01])$/;

export function inspectRequestHead(buf) {
  const sep = buf.indexOf(CRLF2);
  if (sep === -1) return null;
  const headLength = sep + 4;
  const fail = (reason) => ({ ok: false, reason, headLength });
  const text = buf.latin1Slice(0, sep);
  if (/\0|\r(?!\n)|(?<!\r)\n/.test(text)) return fail('stray CR, LF or NUL in the request head');
  const lines = text.split('\r\n');
  const requestLine = lines[0];
  const m = REQUEST_LINE_RE.exec(requestLine);
  if (!m) return fail('malformed request line');

  const fields = [];
  let host = '';
  let hostCount = 0;
  let hasUpgrade = false;
  let connectionHasUpgrade = false;
  let transferCodings = null;
  let contentLength = null;
  let contentLengthInvalid = false;

  for (let i = 1; i < lines.length; i += 1) {
    const raw = lines[i];
    if (raw[0] === ' ' || raw[0] === '\t') return fail('obsolete header line folding');
    const colon = raw.indexOf(':');
    if (colon <= 0 || !TOKEN_RE.test(raw.slice(0, colon))) return fail('malformed header line');
    const name = raw.slice(0, colon).toLowerCase();
    const value = raw.slice(colon + 1).trim();
    fields.push({ raw, name, value });

    if (name === 'host') {
      hostCount += 1;
      host = value;
    } else if (name === 'upgrade') {
      hasUpgrade = true;
    } else if (name === 'connection') {
      if (!connectionHasUpgrade && tokenListContains(value, 'upgrade')) connectionHasUpgrade = true;
    } else if (name === 'transfer-encoding') {
      for (const part of value.split(',')) {
        const coding = part.trim().toLowerCase();
        if (coding) {
          if (!transferCodings) transferCodings = [];
          transferCodings.push(coding);
        }
      }
    } else if (name === 'content-length') {
      if (!/^\d{1,15}$/.test(value)) {
        contentLengthInvalid = true;
      } else {
        const parsed = Number(value);
        if (contentLength === null) contentLength = parsed;
        else if (contentLength !== parsed) contentLengthInvalid = true;
      }
    }
  }

  if (hostCount !== 1 || host === '') {
    return fail(hostCount > 1 ? 'more than one Host header' : 'missing Host header');
  }
  const method = m[1];
  const upgrade = method === 'CONNECT' || (hasUpgrade && connectionHasUpgrade);

  let bodyMode = 'none';
  let resolvedLength = 0;
  if (transferCodings && transferCodings.length > 0) {
    if (contentLength !== null || contentLengthInvalid) return fail('both Transfer-Encoding and Content-Length');
    if (transferCodings.at(-1) !== 'chunked') return fail('unsupported Transfer-Encoding');
    bodyMode = 'chunked';
  } else if (contentLength !== null || contentLengthInvalid) {
    if (contentLengthInvalid) return fail('invalid Content-Length');
    resolvedLength = contentLength;
    if (resolvedLength > 0) bodyMode = 'length';
  }

  return {
    ok: true,
    method,
    target: m[2],
    version: `1.${m[3]}`,
    host,
    requestLine,
    fields,
    upgrade,
    bodyMode,
    contentLength: resolvedLength,
    headLength,
  };
}

export function headerValue(info, name) {
  return info.fields.find((field) => field.name === name)?.value;
}

function tokenListContains(value, wanted) {
  for (const part of value.split(',')) {
    if (part.trim().toLowerCase() === wanted) return true;
  }
  return false;
}

// The head forwarded into the tunnel: byte-for-byte the visitor's head, except
// that an ordinary request asks the local service to close the connection
// after its response. One request per tunnel socket is what keeps a proxy that
// reuses upstream connections (Caddy, nginx with keepalive) from sending the
// next visitor's request, for some other subdomain, into this tunnel.
const CONNECTION_FIELDS = new Set(['connection', 'keep-alive', 'proxy-connection']);

export function buildForwardHead(info, { stripAuthorization = false } = {}) {
  const lines = [info.requestLine];
  for (const field of info.fields) {
    if (!info.upgrade && CONNECTION_FIELDS.has(field.name)) continue;
    if (stripAuthorization && field.name === 'authorization') continue;
    lines.push(field.raw);
  }
  if (!info.upgrade) lines.push('Connection: close');
  return Buffer.from(`${lines.join('\r\n')}\r\n\r\n`, 'latin1');
}

// Counts the body of one request (Content-Length or chunked) so the server
// knows where it ends. consume() returns how many bytes of a chunk belong to
// the body; onData, when given, receives the decoded chunk data, which is how
// the client's inspector un-chunks a captured body.
const HEX = new Map([...'0123456789abcdefABCDEF'].map((ch) => [ch.charCodeAt(0), Number.parseInt(ch, 16)]));
const CR = 0x0d;
const LF = 0x0a;

export class BodyFramer {
  constructor(mode, length = 0) {
    this.mode = mode;
    this.remaining = mode === 'length' ? length : 0;
    this.done = mode === 'none' || (mode === 'length' && length === 0);
    this.error = null;
    this.state = 'size';
    this.size = 0;
    this.digits = 0;
  }

  consume(chunk, onData) {
    if (this.done) return 0;
    if (this.mode === 'length') {
      const n = Math.min(this.remaining, chunk.length);
      if (onData && n > 0) onData(chunk.subarray(0, n));
      this.remaining -= n;
      if (this.remaining === 0) this.done = true;
      return n;
    }
    let i = 0;
    while (i < chunk.length && !this.done) {
      const byte = chunk[i];
      switch (this.state) {
        case 'size':
          if (HEX.has(byte) && this.digits < 13) {
            this.size = this.size * 16 + HEX.get(byte);
            this.digits += 1;
          } else if (this.digits > 0 && (byte === 0x3b || byte === 0x20 || byte === 0x09)) {
            this.state = 'ext';
          } else if (this.digits > 0 && byte === CR) {
            this.state = 'size-lf';
          } else {
            return this.fail(i);
          }
          i += 1;
          break;
        case 'ext':
          if (byte === LF) return this.fail(i);
          if (byte === CR) this.state = 'size-lf';
          i += 1;
          break;
        case 'size-lf':
          if (byte !== LF) return this.fail(i);
          i += 1;
          if (this.size === 0) {
            this.state = 'trailer-start';
          } else {
            this.state = 'data';
            this.remaining = this.size;
          }
          break;
        case 'data': {
          const n = Math.min(this.remaining, chunk.length - i);
          if (onData) onData(chunk.subarray(i, i + n));
          this.remaining -= n;
          i += n;
          if (this.remaining === 0) this.state = 'data-cr';
          break;
        }
        case 'data-cr':
          if (byte !== CR) return this.fail(i);
          this.state = 'data-lf';
          i += 1;
          break;
        case 'data-lf':
          if (byte !== LF) return this.fail(i);
          this.state = 'size';
          this.size = 0;
          this.digits = 0;
          i += 1;
          break;
        case 'trailer-start':
          if (byte === LF) return this.fail(i);
          this.state = byte === CR ? 'end-lf' : 'trailer';
          i += 1;
          break;
        case 'trailer':
          if (byte === LF) return this.fail(i);
          if (byte === CR) this.state = 'trailer-lf';
          i += 1;
          break;
        case 'trailer-lf':
          if (byte !== LF) return this.fail(i);
          this.state = 'trailer-start';
          i += 1;
          break;
        case 'end-lf':
          if (byte !== LF) return this.fail(i);
          this.done = true;
          i += 1;
          break;
        default:
          return this.fail(i);
      }
    }
    return i;
  }

  fail(consumed) {
    this.error = 'malformed chunked body';
    this.done = true;
    return consumed;
  }
}

// ---------------------------------------------------------------------------
// Visitor addresses and --allow-ip.
// ---------------------------------------------------------------------------
export function normalizeAddress(address) {
  const text = String(address ?? '').trim();
  return text.startsWith('::ffff:') && net.isIPv4(text.slice(7)) ? text.slice(7) : text;
}

function isLoopbackAddress(address) {
  return address === '::1' || address.startsWith('127.');
}

// The address a request came from. A loopback peer is the local TLS proxy
// (nginx, Caddy), which reports the visitor in X-Forwarded-For: its last
// entry is the address the proxy itself saw, so a visitor cannot forge it.
// X-Real-IP is the fallback. `header(name)` returns a request header.
export function visitorAddress(peer, header) {
  const address = normalizeAddress(peer);
  if (!isLoopbackAddress(address)) return address;
  const forwarded = header('x-forwarded-for');
  if (typeof forwarded === 'string' && forwarded.trim()) {
    const last = normalizeAddress(forwarded.split(',').at(-1));
    if (net.isIP(last)) return last;
  }
  const real = normalizeAddress(header('x-real-ip') ?? '');
  return net.isIP(real) ? real : address;
}

// "203.0.113.7,10.0.0.0/8,2001:db8::/32" (or an array of the same) as a
// checker for visitor addresses.
export function parseAllowList(input) {
  const entries = (Array.isArray(input) ? input : String(input ?? '').split(','))
    .map((entry) => String(entry).trim())
    .filter(Boolean);
  if (entries.length === 0 || entries.length > 64) {
    throw new TypeError('--allow-ip needs 1 to 64 addresses or ranges, separated by commas');
  }
  const list = new net.BlockList();
  for (const entry of entries) {
    const [address, bits, extra] = entry.split('/');
    const family = net.isIPv4(address) ? 'ipv4' : net.isIPv6(address) ? 'ipv6' : null;
    const max = family === 'ipv4' ? 32 : 128;
    if (!family || extra !== undefined || (bits !== undefined && (!/^\d{1,3}$/.test(bits) || Number(bits) > max))) {
      throw new TypeError(`--allow-ip: "${entry}" is not an IP address or range`);
    }
    if (bits === undefined) list.addAddress(address, family);
    else list.addSubnet(address, Number(bits), family);
  }
  return {
    entries,
    allows(address) {
      const value = normalizeAddress(address);
      const family = net.isIPv4(value) ? 'ipv4' : net.isIPv6(value) ? 'ipv6' : null;
      return family !== null && list.check(value, family);
    },
  };
}

// "90s", "30m", "2h", "1h30m", "1d": a tunnel's --ttl in milliseconds.
export function parseDuration(text) {
  const value = String(text ?? '').trim().toLowerCase();
  const m = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(value);
  if (!value || !m) throw new TypeError(`--ttl: "${text}" is not a duration such as 30m, 2h or 1h30m`);
  const [, d = 0, h = 0, min = 0, s = 0] = m;
  const ms = (((Number(d) * 24 + Number(h)) * 60 + Number(min)) * 60 + Number(s)) * 1000;
  if (ms < 10_000 || ms > 30 * 24 * 3_600_000) throw new TypeError('--ttl must be between 10s and 30d');
  return ms;
}

// ---------------------------------------------------------------------------
// Basic auth for a tunnel (`porthop http 3000 --basic-auth user:pass`). The
// server keeps only a hash of the credentials.
// ---------------------------------------------------------------------------
export function validateBasicAuth(value) {
  if (typeof value !== 'string' || value.length < 3 || value.length > 256) {
    return 'must look like user:password (3-256 characters)';
  }
  const colon = value.indexOf(':');
  if (colon <= 0 || colon === value.length - 1) return 'must look like user:password';
  if (/[\x00-\x1f\x7f]/.test(value)) return 'must not contain control characters';
  return null;
}

export function hashSecret(value) {
  return crypto.createHash('sha256').update(String(value)).digest();
}

export function basicAuthMatches(header, expectedHash) {
  if (typeof header !== 'string' || !expectedHash) return false;
  const m = /^basic[ \t]+([A-Za-z0-9+/]+={0,2})[ \t]*$/i.exec(header);
  if (!m) return false;
  return crypto.timingSafeEqual(hashSecret(Buffer.from(m[1], 'base64').toString('utf8')), expectedHash);
}

export function stripHostPort(host) {
  if (!host) return '';
  const s = String(host).trim().toLowerCase();
  const i = s.lastIndexOf(':');
  // Keep IPv6 literals such as [::1]:8080 intact.
  if (i !== -1 && i > s.lastIndexOf(']')) return s.slice(0, i);
  return s;
}

// Subdomain extraction relative to the bare server host.
//   "k3x9fa.tunnel.example.com" (base "tunnel.example.com") -> "k3x9fa"
//   "tunnel.example.com" -> null  (bare host = control plane)
//   anything else      -> undefined (not our domain)
export function subdomainFromHost(hostHeader, baseDomain) {
  if (!hostHeader) return undefined;
  const host = stripHostPort(hostHeader);
  if (!host || !baseDomain) return undefined;
  if (host === baseDomain) return null;
  if (host.endsWith(`.${baseDomain}`)) {
    const sub = host.slice(0, host.length - baseDomain.length - 1);
    return sub || undefined;
  }
  return undefined;
}

const HOST_HEADER_RE = /(\r\n|\n|^)host:[ \t]*[^\r\n]*/i;

export function rewriteHostHeader(chunk, hostValue) {
  const sep = chunk.indexOf(CRLF2);
  const headEnd = sep === -1 ? chunk.length : sep + 4;
  const text = chunk.latin1Slice(0, headEnd);
  if (!HOST_HEADER_RE.test(text)) return chunk;
  const rewritten = Buffer.from(text.replace(HOST_HEADER_RE, `$1host: ${hostValue}`), 'latin1');
  return headEnd === chunk.length ? rewritten : Buffer.concat([rewritten, chunk.subarray(headEnd)]);
}

// ---------------------------------------------------------------------------
// Responses written straight onto raw sockets (public side has no http.Server).
// Static pages are built once and reused directly without per-request copying.
// ---------------------------------------------------------------------------
function cachedResponse(build) {
  let buf = null;
  return () => (buf ??= build());
}

export const errors = {
  badRequest: cachedResponse(() => rawPageResponse(400, 'Bad Request', pages.badRequest())),
  authRequired: cachedResponse(() => rawPageResponse(401, 'Unauthorized', pages.authRequired(), [
    'WWW-Authenticate: Basic realm="porthop", charset="UTF-8"',
  ])),
  forbidden: cachedResponse(() => rawPageResponse(403, 'Forbidden', pages.forbidden())),
  notFound: (host) => rawPageResponse(404, 'Not Found', pages.notFound(host)),
  timeout: cachedResponse(() => rawPageResponse(408, 'Request Timeout', pages.timeout())),
  tooMany: cachedResponse(() => rawPageResponse(429, 'Too Many Requests', pages.tooMany())),
  tooLarge: cachedResponse(() => rawPageResponse(431, 'Request Header Fields Too Large', pages.tooLarge())),
  badGateway: cachedResponse(() => rawPageResponse(502, 'Bad Gateway', pages.badGateway())),
  sessionEnded: cachedResponse(() => rawPageResponse(502, 'Bad Gateway', pages.sessionEnded())),
  unavailable: cachedResponse(() => rawPageResponse(503, 'Service Unavailable', pages.unavailable())),
};


// ---------------------------------------------------------------------------
// Subdomains, tokens, misc.
// ---------------------------------------------------------------------------
export function isValidSubdomain(s) {
  return typeof s === 'string' && SUBDOMAIN_RE.test(s) && !RESERVED_SUBDOMAINS.has(s);
}

export function randomSubdomain(len = 6) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const alphabetLen = alphabet.length;
  const limit = 256 - (256 % alphabetLen); // unbiased rejection sampling
  let bytes = crypto.randomBytes(len * 2);
  let i = 0;
  let out = '';
  while (out.length < len) {
    if (i >= bytes.length) {
      bytes = crypto.randomBytes(len * 2);
      i = 0;
    }
    const b = bytes[i++];
    if (b < limit) out += alphabet[b % alphabetLen];
  }
  return out;
}

export function toJSONSafe(value) {
  return JSON.parse(JSON.stringify(value));
}

export function tryParseJson(str) {
  try {
    const v = JSON.parse(str);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

// Constant-time comparison of a presented value `a` with a stored secret `b`.
// The work always covers all of `b` (compared with itself when the lengths
// differ), so the time depends on neither `a` nor where the two differ.
export function tokensMatch(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length === 0 || b.length === 0) return false;
  const presented = Buffer.from(a);
  const secret = Buffer.from(b);
  const sameLength = presented.length === secret.length;
  return crypto.timingSafeEqual(sameLength ? presented : secret, secret) && sameLength;
}


// ---------------------------------------------------------------------------
// Destroy helpers: loud sockets must never take the process down.
// ---------------------------------------------------------------------------
export function destroyQuietly(socket) {
  if (!socket) return;
  try {
    socket.destroy();
  } catch {
    /* already gone */
  }
}

export function terminateQuietly(ws) {
  if (!ws) return;
  try {
    ws.terminate();
  } catch {
    /* already gone */
  }
}

export function closeQuietly(ws, code, reason) {
  if (!ws) return;
  try {
    ws.close(code, reason);
  } catch {
    /* already closed */
  }
}
