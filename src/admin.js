import crypto from 'node:crypto';
import { isValidSubdomain, randomSubdomain, stripHostPort, tokensMatch, visitorAddress } from './util.js';
import { BASE_CSS } from './pages.js';

const PREFIX = '/_admin';
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 60_000;
const LOGIN_MAX_ATTEMPTS = 10;
const TRACKED_ADDRESSES_MAX = 10_000;

// Behind the installer's nginx every request comes from 127.0.0.1, so a
// per-address limit keyed on the socket would lock the owner out together
// with whoever is guessing. Count the address the local proxy reports.
export function clientAddress(req) {
  return visitorAddress(req.socket?.remoteAddress ?? 'unknown', (name) => req.headers[name]);
}

export class AdminPanel {
  constructor({ password, domain, scheme, store, registry, onTokenRevoked }) {
    this.password = String(password ?? '');
    this.domain = domain;
    this.origin = `${scheme}://${domain}`;
    this.secureCookie = scheme === 'https';
    this.store = store;
    this.registry = registry;
    this.onTokenRevoked = onTokenRevoked;
    this.sessions = new Map();
    this.loginAttempts = new Map();
  }

  async handle(req, res, pathname) {
    if (!this.password || stripHostPort(req.headers.host) !== this.domain) {
      return this.sendJson(res, 404, { error: 'not found' });
    }
    if ((pathname === PREFIX || pathname === `${PREFIX}/`) && req.method === 'GET') {
      return this.send(res, 200, 'text/html; charset=utf-8', PANEL_HTML);
    }
    if (pathname === `${PREFIX}/app.js` && req.method === 'GET') {
      return this.send(res, 200, 'text/javascript; charset=utf-8', PANEL_JS);
    }
    if (pathname === `${PREFIX}/app.css` && req.method === 'GET') {
      return this.send(res, 200, 'text/css; charset=utf-8', PANEL_CSS);
    }
    if (!pathname.startsWith(`${PREFIX}/api/`)) return this.sendJson(res, 404, { error: 'not found' });

    if (req.method === 'POST' && pathname === `${PREFIX}/api/login`) {
      return this.login(req, res);
    }
    if (req.method === 'GET' && pathname === `${PREFIX}/api/session`) {
      const session = this.sessionFor(req);
      return this.sendJson(res, 200, session
        ? { authenticated: true, csrfToken: session.csrfToken }
        : { authenticated: false });
    }

    if (req.method === 'GET' && pathname === `${PREFIX}/api/keys`) {
      if (!this.sessionFor(req)) return this.sendJson(res, 401, { error: 'authentication required' });
      const tunnels = [...this.registry.values()].filter((tunnel) => !tunnel.dead);
      const keys = this.store.list().map((key) => {
        const record = this.store.findFileEntry(key.id);
        const live = record ? tunnels.filter((tunnel) => tokensMatch(tunnel.token, record[0])) : [];
        return {
          ...key,
          active: live.length > 0,
          url: key.subdomain ? this.urlFor(key.subdomain) : null,
          tunnels: live.map((tunnel) => ({
            subdomain: tunnel.subdomain,
            url: this.urlFor(tunnel.subdomain),
            since: new Date(tunnel.createdAt).toISOString(),
            basicAuth: Boolean(tunnel.basicAuthHash),
            allowIp: Boolean(tunnel.allowList),
          })),
        };
      });
      return this.sendJson(res, 200, { keys });
    }

    const session = this.requireMutationSession(req, res);
    if (!session) return;
    if (req.method === 'POST' && pathname === `${PREFIX}/api/logout`) {
      this.sessions.delete(session.id);
      return this.sendJson(res, 200, { ok: true }, { 'Set-Cookie': this.clearCookie() });
    }
    if (req.method === 'POST' && pathname === `${PREFIX}/api/keys`) {
      return this.createKey(req, res);
    }

    const rotate = pathname.match(/^\/_admin\/api\/keys\/([a-f0-9-]{16,64})\/rotate$/i);
    if (req.method === 'POST' && rotate) return this.rotateKey(res, rotate[1]);
    const revoke = pathname.match(/^\/_admin\/api\/keys\/([a-f0-9-]{16,64})$/i);
    if (req.method === 'DELETE' && revoke) return this.revokeKey(res, revoke[1]);
    return this.sendJson(res, 404, { error: 'not found' });
  }

  originScheme() {
    return this.origin.slice(0, this.origin.indexOf('://'));
  }

  urlFor(subdomain) {
    return `${this.originScheme()}://${subdomain}.${this.domain}`;
  }

  // Expired sessions and old login counters would otherwise pile up.
  prune(now) {
    for (const [id, session] of this.sessions) {
      if (session.expiresAt <= now) this.sessions.delete(id);
    }
    for (const [address, attempts] of this.loginAttempts) {
      if (attempts.resetAt <= now && !(attempts.blockedUntil > now)) this.loginAttempts.delete(address);
    }
  }

  originIsTrusted(req) {
    if (typeof req.headers.origin !== 'string' || typeof req.headers.host !== 'string') return false;
    try {
      const requestOrigin = new URL(`${this.originScheme()}://${req.headers.host}`).origin;
      return new URL(req.headers.origin).origin === requestOrigin;
    } catch {
      return false;
    }
  }

  async login(req, res) {
    if (!this.originIsTrusted(req)) return this.sendJson(res, 403, { error: 'invalid origin' });
    const address = clientAddress(req);
    const now = Date.now();
    this.prune(now);
    const attempts = this.loginAttempts.get(address);
    if (attempts?.blockedUntil > now) return this.sendJson(res, 429, { error: 'try again later' });
    if (!attempts && this.loginAttempts.size >= TRACKED_ADDRESSES_MAX) {
      return this.sendJson(res, 429, { error: 'try again later' });
    }

    let body;
    try {
      body = await this.readJson(req);
    } catch (error) {
      return this.sendJson(res, error.statusCode ?? 400, { error: error.statusCode === 413 ? 'request too large' : 'invalid request' });
    }
    if (typeof body.password !== 'string' || !tokensMatch(body.password, this.password)) {
      const current = attempts?.resetAt > now ? attempts : { count: 0, resetAt: now + LOGIN_WINDOW_MS };
      current.count += 1;
      if (current.count >= LOGIN_MAX_ATTEMPTS) current.blockedUntil = now + LOGIN_WINDOW_MS;
      this.loginAttempts.set(address, current);
      return this.sendJson(res, 401, { error: 'invalid credentials' });
    }

    this.loginAttempts.delete(address);
    const id = crypto.randomBytes(32).toString('base64url');
    const csrfToken = crypto.randomBytes(32).toString('base64url');
    this.sessions.set(id, { id, csrfToken, expiresAt: now + SESSION_TTL_MS });
    return this.sendJson(res, 200, { csrfToken }, { 'Set-Cookie': this.sessionCookie(id) });
  }

  requireMutationSession(req, res) {
    if (!this.originIsTrusted(req)) {
      this.sendJson(res, 403, { error: 'invalid origin' });
      return null;
    }
    const session = this.sessionFor(req);
    if (!session) {
      this.sendJson(res, 401, { error: 'authentication required' });
      return null;
    }
    const csrf = req.headers['x-porthop-csrf'];
    if (typeof csrf !== 'string' || !tokensMatch(csrf, session.csrfToken)) {
      this.sendJson(res, 403, { error: 'invalid csrf token' });
      return null;
    }
    return session;
  }

  sessionFor(req) {
    const cookie = req.headers.cookie ?? '';
    const id = cookie.split(';').map((part) => part.trim()).find((part) => part.startsWith('porthop_admin_session='))?.slice('porthop_admin_session='.length);
    if (!id) return null;
    const session = this.sessions.get(id);
    if (!session) return null;
    if (session.expiresAt <= Date.now()) {
      this.sessions.delete(id);
      return null;
    }
    return session;
  }

  async createKey(req, res) {
    let body;
    try {
      body = await this.readJson(req);
    } catch (error) {
      return this.sendJson(res, error.statusCode ?? 400, { error: error.statusCode === 413 ? 'request too large' : 'invalid request' });
    }
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    let subdomain = typeof body.subdomain === 'string' ? body.subdomain.trim().toLowerCase() : '';
    const anySubdomain = body.anySubdomain === true;
    if (!name || name.length > 80) return this.sendJson(res, 400, { error: 'name must be 1-80 characters' });
    if (!subdomain) subdomain = this.availableSubdomain();
    if (!isValidSubdomain(subdomain)) return this.sendJson(res, 400, { error: 'invalid subdomain' });
    if (this.registry.has(subdomain) || this.store.isReservedForOtherToken('', subdomain)) {
      return this.sendJson(res, 409, { error: 'subdomain is already reserved' });
    }
    try {
      const key = this.store.create({ name, subdomain, anySubdomain });
      return this.sendJson(res, 201, {
        key: { id: key.id, name: key.name, subdomain: key.subdomain, anySubdomain, url: this.urlFor(key.subdomain) },
        token: key.token,
      });
    } catch (error) {
      return this.sendJson(res, 400, { error: error.message });
    }
  }

  rotateKey(res, id) {
    const key = this.store.rotate(id);
    if (!key) return this.sendJson(res, 404, { error: 'key not found' });
    this.onTokenRevoked(key.previousToken);
    return this.sendJson(res, 200, {
      key: { id: key.id, name: key.name, subdomain: key.subdomain, url: key.subdomain ? this.urlFor(key.subdomain) : null },
      token: key.token,
    });
  }

  revokeKey(res, id) {
    const token = this.store.revoke(id);
    if (!token) return this.sendJson(res, 404, { error: 'key not found' });
    this.onTokenRevoked(token);
    return this.sendJson(res, 200, { ok: true });
  }

  availableSubdomain() {
    for (let i = 0; i < 32; i += 1) {
      const subdomain = randomSubdomain(6);
      if (!this.registry.has(subdomain) && !this.store.isReservedForOtherToken('', subdomain)) return subdomain;
    }
    throw new Error('could not allocate a stable subdomain');
  }

  async readJson(req) {
    const contentType = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/json') throw new TypeError('JSON request required');
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 8192) {
        const error = new Error('request too large');
        error.statusCode = 413;
        throw error;
      }
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new TypeError('object required');
    return body;
  }

  sessionCookie(id) {
    return `porthop_admin_session=${id}; Path=${PREFIX}; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${this.secureCookie ? '; Secure' : ''}`;
  }

  clearCookie() {
    return `porthop_admin_session=; Path=${PREFIX}; HttpOnly; SameSite=Strict; Max-Age=0${this.secureCookie ? '; Secure' : ''}`;
  }

  send(res, status, contentType, body, extraHeaders = {}) {
    res.writeHead(status, {
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      ...extraHeaders,
    });
    res.end(body);
  }

  sendJson(res, status, value, extraHeaders = {}) {
    return this.send(res, status, 'application/json; charset=utf-8', JSON.stringify(value), extraHeaders);
  }
}

const PANEL_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Keys · porthop</title>
<link rel="stylesheet" href="${PREFIX}/app.css">
<script src="${PREFIX}/app.js" defer></script>
</head>
<body>
<header class="bar">
  <span class="mark">porthop</span>
  <span id="host" class="host muted"></span>
  <button id="logout" class="quiet small" hidden>Sign out</button>
</header>
<main class="wrap">
  <p id="notice" class="notice" role="status"></p>

  <section id="login-panel" class="login" hidden>
    <h1>Sign in</h1>
    <p class="muted">Manage the keys of this porthop server.</p>
    <form id="login-form">
      <label for="password">Password</label>
      <input id="password" type="password" autocomplete="current-password" required>
      <button>Sign in</button>
    </form>
  </section>

  <section id="keys-panel" hidden>
    <div class="heading">
      <div>
        <h1>Keys</h1>
        <p class="muted">Each key has its own address and can run up to 5 tunnels at once.</p>
      </div>
      <button id="refresh" class="quiet small">Refresh</button>
    </div>

    <form id="create-form" class="create">
      <input id="key-name" maxlength="80" required placeholder="Name, for example laptop" aria-label="Name">
      <input id="key-subdomain" maxlength="32" pattern="[a-z0-9\\-]{3,32}" placeholder="Subdomain (optional)" aria-label="Subdomain">
      <button>Create key</button>
      <label class="check"><input id="key-any" type="checkbox"> Also allow other subdomains with <code>--subdomain</code></label>
    </form>

    <div id="issued" class="issued" hidden>
      <p>Copy this key now. It is shown only once.</p>
      <pre id="issued-text"></pre>
      <div class="row">
        <button id="copy-key" class="quiet small">Copy key</button>
        <button id="copy-command" class="quiet small">Copy setup command</button>
      </div>
    </div>

    <ul id="key-list" class="keys"></ul>
  </section>
</main>
</body>
</html>`;

const PANEL_CSS = `${BASE_CSS}
.bar{display:flex;align-items:center;gap:14px;max-width:880px;margin:0 auto;padding:22px 24px}
.host{font:13px var(--mono)}
#logout{margin-left:auto}
.small{padding:5px 11px;font-size:13px}
.wrap{max-width:880px;margin:0 auto;padding:4px 24px 80px}
.notice{min-height:22px;margin:0 0 8px;font-size:14px;color:var(--muted)}
.notice.error{color:var(--bad)}
.login{max-width:360px;margin:10vh auto 0}
.login form{display:grid;gap:8px;margin-top:28px}
.login label{font-size:13px;color:var(--muted)}
.login button{justify-self:start;margin-top:8px}
.heading{display:flex;align-items:flex-end;justify-content:space-between;gap:16px;margin:20px 0 20px}
.create{display:grid;grid-template-columns:1fr 1fr auto;gap:10px;padding:16px;border:1px solid var(--line);border-radius:10px}
.check{grid-column:1/-1;display:flex;align-items:center;gap:8px;font-size:13px;color:var(--muted)}
.check input{width:15px;height:15px;margin:0}
.issued{margin-top:12px;padding:16px;border:1px solid var(--line);border-radius:10px;background:var(--soft)}
.issued p{font-size:14px}
.issued pre{margin:10px 0 12px;white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.6}
.row{display:flex;gap:8px;flex-wrap:wrap}
.keys{list-style:none;margin:28px 0 0;padding:0;border-top:1px solid var(--line)}
.key{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:16px;align-items:start;padding:16px 0;border-bottom:1px solid var(--line)}
.name{font-weight:600;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.tag{font:500 11px var(--sans);color:var(--muted);border:1px solid var(--line);border-radius:999px;padding:1px 8px}
.url{display:inline-block;margin-top:3px;font:13px var(--mono);overflow-wrap:anywhere;text-decoration:none}
.url:hover{text-decoration:underline}
.state{display:flex;align-items:center;gap:7px;margin-top:8px;font-size:13px;color:var(--muted)}
.state::before{content:"";width:7px;height:7px;border-radius:50%;background:var(--line)}
.state.online{color:var(--fg)}
.state.online::before{background:var(--ok)}
.live{list-style:none;margin:6px 0 0;padding:0;font:13px var(--mono);color:var(--muted)}
.live li{margin-top:2px;overflow-wrap:anywhere}
.actions{display:flex;gap:8px}
.empty{padding:18px 0;color:var(--muted)}
@media(max-width:640px){.create{grid-template-columns:1fr}.key{grid-template-columns:1fr}}`;

const PANEL_JS = `'use strict';
const $ = (id) => document.getElementById(id);
let csrfToken = '';
let issued = { token: '', command: '' };

function notice(text, isError) {
  $('notice').textContent = text || '';
  $('notice').className = isError ? 'notice error' : 'notice';
}

async function call(path, method = 'GET', body) {
  const headers = {};
  if (method !== 'GET') {
    headers['Content-Type'] = 'application/json';
    headers['X-Porthop-CSRF'] = csrfToken;
  }
  const response = await fetch(path, {
    method,
    headers,
    credentials: 'same-origin',
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let value = {};
  try {
    value = await response.json();
  } catch {}
  if (!response.ok) throw new Error(value.error || 'Request failed');
  return value;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function show(view) {
  $('login-panel').hidden = view !== 'login';
  $('keys-panel').hidden = view !== 'keys';
  $('logout').hidden = view !== 'keys';
  if (view === 'login') hideIssued();
}

function hideIssued() {
  issued = { token: '', command: '' };
  $('issued').hidden = true;
  $('issued-text').textContent = '';
}

function reveal(token, url) {
  issued = { token, command: 'npx porthop authtoken ' + token + ' --server ' + location.host };
  $('issued-text').textContent = token + '\\n\\n' + issued.command + (url ? '\\n\\nAddress: ' + url : '');
  $('issued').hidden = false;
}

async function copy(text, button) {
  try {
    await navigator.clipboard.writeText(text);
    const label = button.textContent;
    button.textContent = 'Copied';
    setTimeout(() => { button.textContent = label; }, 1500);
  } catch {
    notice('Copy failed. Select the text and copy it by hand.', true);
  }
}

function keyRow(key) {
  const row = el('li', 'key');
  const info = el('div');
  const name = el('div', 'name', key.name);
  if (key.anySubdomain) name.append(el('span', 'tag', 'any subdomain'));
  info.append(name);
  if (key.url) {
    const link = el('a', 'url', key.url.replace(/^https?:\\/\\//, ''));
    link.href = key.url;
    link.target = '_blank';
    link.rel = 'noreferrer';
    info.append(link);
  }
  const tunnels = key.tunnels || [];
  const stable = tunnels.find((tunnel) => tunnel.url === key.url);
  const notes = [];
  if (stable && stable.basicAuth) notes.push('password');
  if (stable && stable.allowIp) notes.push('IP allowlist');
  info.append(el('span', 'state' + (key.active ? ' online' : ''), (key.active ? 'Online' : 'Offline') + (notes.length ? ' · ' + notes.join(', ') : '')));
  const others = tunnels.filter((tunnel) => tunnel !== stable);
  if (others.length > 0) {
    const live = el('ul', 'live');
    for (const tunnel of others) {
      const item = el('li');
      const link = el('a', '', tunnel.url.replace(/^https?:\\/\\//, ''));
      link.href = tunnel.url;
      link.target = '_blank';
      link.rel = 'noreferrer';
      item.append(link);
      item.title = 'Online since ' + new Date(tunnel.since).toLocaleString();
      live.append(item);
    }
    info.append(live);
  }

  const actions = el('div', 'actions');
  const rotate = el('button', 'quiet small', 'Rotate');
  rotate.title = 'Replace the secret and keep the address';
  rotate.addEventListener('click', async () => {
    if (!confirm('Rotate "' + key.name + '"? Its current secret stops working and its tunnels disconnect.')) return;
    try {
      const result = await call('/_admin/api/keys/' + encodeURIComponent(key.id) + '/rotate', 'POST', {});
      reveal(result.token, result.key.url);
      await loadKeys();
      notice('Key rotated.');
    } catch (error) {
      notice(error.message, true);
    }
  });
  const revoke = el('button', 'danger small', 'Revoke');
  revoke.addEventListener('click', async () => {
    if (!confirm('Revoke "' + key.name + '"? Its tunnels close and its address is released.')) return;
    try {
      await call('/_admin/api/keys/' + encodeURIComponent(key.id), 'DELETE');
      hideIssued();
      await loadKeys();
      notice('Key revoked.');
    } catch (error) {
      notice(error.message, true);
    }
  });
  actions.append(rotate, revoke);
  row.append(info, actions);
  return row;
}

async function loadKeys() {
  const result = await call('/_admin/api/keys');
  const list = $('key-list');
  list.replaceChildren();
  if (result.keys.length === 0) {
    list.append(el('li', 'empty', 'No keys yet. Create one above.'));
    return;
  }
  for (const key of result.keys) list.append(keyRow(key));
}

$('host').textContent = location.host;

$('login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  notice('');
  try {
    const response = await fetch('/_admin/api/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: $('password').value }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Sign-in failed');
    csrfToken = result.csrfToken;
    $('password').value = '';
    show('keys');
    await loadKeys();
  } catch (error) {
    notice(error.message, true);
  }
});

$('create-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  notice('');
  hideIssued();
  try {
    const result = await call('/_admin/api/keys', 'POST', {
      name: $('key-name').value,
      subdomain: $('key-subdomain').value,
      anySubdomain: $('key-any').checked,
    });
    reveal(result.token, result.key.url);
    $('create-form').reset();
    await loadKeys();
    notice('Key created.');
  } catch (error) {
    notice(error.message, true);
  }
});

$('copy-key').addEventListener('click', (event) => copy(issued.token, event.currentTarget));
$('copy-command').addEventListener('click', (event) => copy(issued.command, event.currentTarget));
$('refresh').addEventListener('click', () => loadKeys().then(() => notice('')).catch((error) => notice(error.message, true)));

$('logout').addEventListener('click', async () => {
  try {
    await call('/_admin/api/logout', 'POST', {});
  } catch {}
  csrfToken = '';
  show('login');
  notice('Signed out.');
});

(async () => {
  try {
    const session = await call('/_admin/api/session');
    if (!session.authenticated) {
      show('login');
      return;
    }
    csrfToken = session.csrfToken;
    show('keys');
    await loadKeys();
  } catch {
    show('login');
  }
})();
`;
