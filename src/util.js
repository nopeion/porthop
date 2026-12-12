import crypto from 'node:crypto';
import process from 'node:process';

export const VERSION = '1.0.0';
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
export function parseRequestHead(buf) {
  const sep = buf.indexOf('\r\n\r\n');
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

export function rewriteHostHeader(chunk, hostValue) {
  const text = chunk.latin1Slice(0, chunk.length);
  const re = /(\r\n|\n|^)host:[ \t]*[^\r\n]*/i;
  if (!re.test(text)) return chunk;
  return Buffer.from(text.replace(re, `$1host: ${hostValue}`), 'latin1');
}

// ---------------------------------------------------------------------------
// Responses written straight onto raw sockets (public side has no http.Server).
// ---------------------------------------------------------------------------
export function htmlResponse(status, reason, title, bodyHtml) {
  const page = [
    '<!doctype html>',
    '<html>',
    '<head>',
    '<meta charset="utf-8">',
    `<title>${escapeHtml(title)}</title>`,
    '<style>',
    'body{font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;margin:12vh auto;max-width:620px;padding:0 24px;color:#1c1e21;line-height:1.5}',
    'h1{font-size:22px;margin:0 0 12px;font-weight:600}',
    'p{margin:0 0 10px;color:#4b5563}',
    'hr{border:0;border-top:1px solid #e5e7eb;margin:28px 0 12px}',
    'small{color:#9ca3af;font-size:12px}',
    '</style>',
    '</head>',
    '<body>',
    `<h1>${status} ${escapeHtml(reason)}</h1>`,
    `<p>${bodyHtml}</p>`,
    '<hr>',
    '<small>porthop</small>',
    '</body>',
    '</html>',
  ].join('\n');
  const head = [
    `HTTP/1.1 ${status} ${reason}`,
    'Content-Type: text/html; charset=utf-8',
    `Content-Length: ${Buffer.byteLength(page)}`,
    'Connection: close',
    '\r\n',
  ].join('\r\n');
  return Buffer.concat([Buffer.from(head), Buffer.from(page)]);
}

const ERROR_PAGES = {
  badRequest: () => htmlResponse(400, 'Bad Request', 'Bad request', 'porthop could not parse this request.'),
  tooLarge: () => htmlResponse(431, 'Request Header Fields Too Large', 'Request too large', 'The request head exceeded the 32&nbsp;KiB limit.'),
  timeout: () => htmlResponse(408, 'Request Timeout', 'Request timeout', 'No complete request arrived in time.'),
  tooMany: () => htmlResponse(429, 'Too Many Requests', 'Rate limited', 'This tunnel is over its rate limit (100 new connections/second). Retry shortly.'),
  unavailable: () => htmlResponse(503, 'Service Unavailable', 'No tunnel connection available', 'No idle tunnel connection was available. Please retry.'),
  notFound: () => htmlResponse(404, 'Not Found', 'Tunnel not found', 'No tunnel is registered for this host.'),
  badGateway: () => htmlResponse(502, 'Bad Gateway', 'Local service is not running', 'The service behind this tunnel did not accept the forwarded connection.'),
  sessionEnded: () => htmlResponse(502, 'Bad Gateway', 'Tunnel closed', 'The tunnel session ended while your request was being handled.'),
};
export const errors = ERROR_PAGES;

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

// Constant-time string comparison: hash both sides into fixed-length digests
// first (avoids the equal-length requirement and gives uniform timing).
export function tokensMatch(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length === 0 || b.length === 0) return false;
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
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
