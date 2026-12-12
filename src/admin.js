import crypto from 'node:crypto';
import { isValidSubdomain, randomSubdomain, stripHostPort, tokensMatch } from './util.js';

const PREFIX = '/_admin';
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 60_000;
const LOGIN_MAX_ATTEMPTS = 10;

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
      const keys = this.store.list().map((key) => {
        const record = this.store.findFileEntry(key.id);
        const active = record && [...this.registry.values()].some((tunnel) => tokensMatch(tunnel.token, record[0]));
        return {
          ...key,
          active: Boolean(active),
          url: key.subdomain ? `${this.originScheme()}://${key.subdomain}.${this.domain}` : null,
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
    const address = req.socket.remoteAddress ?? 'unknown';
    const now = Date.now();
    const attempts = this.loginAttempts.get(address);
    if (attempts?.blockedUntil > now) return this.sendJson(res, 429, { error: 'try again later' });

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
    if (!name || name.length > 80) return this.sendJson(res, 400, { error: 'name must be 1-80 characters' });
    if (!subdomain) subdomain = this.availableSubdomain();
    if (!isValidSubdomain(subdomain)) return this.sendJson(res, 400, { error: 'invalid subdomain' });
    if (this.registry.has(subdomain) || this.store.isReservedForOtherToken('', subdomain)) {
      return this.sendJson(res, 409, { error: 'subdomain is already reserved' });
    }
    try {
      const key = this.store.create({ name, subdomain });
      return this.sendJson(res, 201, {
        key: { id: key.id, name: key.name, subdomain: key.subdomain, url: `${this.originScheme()}://${key.subdomain}.${this.domain}` },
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
      key: { id: key.id, name: key.name, subdomain: key.subdomain, url: `${this.originScheme()}://${key.subdomain}.${this.domain}` },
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
<title>porthop · control</title>
<link rel="stylesheet" href="${PREFIX}/app.css">
<script src="${PREFIX}/app.js" defer></script>
</head>
<body>
<main class="shell">
  <header class="topbar"><div class="brand"><span class="brand-dot"></span><div><h1>porthop</h1><p>Control your routes</p></div></div><button id="logout" class="quiet" hidden>Sign out</button></header>
  <p id="notice" class="notice" role="status"></p>
  <section id="login-panel" class="login-panel">
    <h2>Owner sign in</h2>
    <p class="intro">This console manages tunnel keys on this server.</p>
    <form id="login-form"><label>Admin password<input id="password" type="password" autocomplete="current-password" required></label><button>Sign in</button></form>
  </section>
  <section id="keys-panel" hidden>
    <div class="page-heading"><div><h2>Routes</h2><p>Each key keeps its address, including while offline.</p></div><button id="refresh" class="quiet">Refresh</button></div>
    <section class="create-section">
      <h3>New access key</h3>
      <form id="create-form" class="create-form"><label>Label<input id="key-name" maxlength="80" required placeholder="Development laptop"></label><label>Stable subdomain<input id="key-subdomain" maxlength="32" pattern="(?:[a-z0-9]|-){3,32}" placeholder="Generated if empty"></label><button>Create key</button></form>
      <p class="hint">The secret appears once. Save it before leaving this page.</p>
      <pre id="issued-key" hidden></pre>
    </section>
    <section class="key-section"><div id="key-list"></div></section>
  </section>
</main>
</body>
</html>`;

const PANEL_CSS = `:root{color-scheme:light;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#eef2ef;color:#162630}*{box-sizing:border-box}body{margin:0;min-height:100vh;background:#eef2ef}button,input{font:inherit}button{border:1px solid #1d5f70;border-radius:5px;background:#1d5f70;color:#fff;padding:10px 15px;font-weight:650;cursor:pointer}button:hover{background:#174d5b}button:focus-visible,input:focus-visible{outline:3px solid #d89b43;outline-offset:2px}button.quiet{background:transparent;color:#244d5a;border-color:#aabbb8}button.quiet:hover{background:#e2ebe7}button.danger{background:transparent;color:#9b453b;border-color:#d8a29b}.shell{width:min(960px,calc(100% - 40px));margin:0 auto;padding:38px 0 64px}.topbar{display:flex;align-items:center;justify-content:space-between;padding-bottom:20px;border-bottom:1px solid #cbd5d2}.brand{display:flex;align-items:center;gap:12px}.brand-dot{width:12px;height:12px;border-radius:50%;background:#d28b36;box-shadow:0 0 0 5px #f7e8d1}.brand h1{font-size:28px;line-height:1;margin:0;letter-spacing:-.045em}.brand p,.intro,.page-heading p,.hint{color:#596c73;font-size:13px}.brand p{margin:5px 0 0}.notice{min-height:20px;margin:16px 0;color:#9b453b;font-size:13px}.login-panel{width:min(440px,100%);margin:76px auto 0;padding:28px 30px;background:#fff;border:1px solid #cbd5d2;border-top:3px solid #1d5f70;border-radius:7px}h2{font-size:20px;letter-spacing:-.02em;margin:0 0 8px}.intro{margin:0 0 24px;line-height:1.5}form label{display:grid;gap:8px;color:#334950;font-size:13px}input{border:1px solid #b9c7c4;background:#fbfcfb;color:#162630;border-radius:5px;padding:11px 12px;min-width:0}#login-form{display:grid;gap:16px}#login-form button{justify-self:start}.page-heading{display:flex;align-items:end;justify-content:space-between;margin:34px 0 24px}.page-heading p{margin:7px 0 0;line-height:1.5}.create-section{padding:20px 0 24px;border-top:2px solid #1d5f70;border-bottom:1px solid #cbd5d2}.create-section h3{font-size:15px;margin:0 0 16px}.create-form{display:grid;grid-template-columns:1fr 1fr auto;gap:12px;align-items:end}.hint{margin:12px 0 0;font-size:12px}.key-section{margin-top:8px}.key{display:grid;grid-template-columns:minmax(0,1fr) auto auto;align-items:center;gap:18px;padding:17px 0;border-bottom:1px solid #cbd5d2}.key-name{font-size:14px;font-weight:650}.key-url{display:block;margin-top:5px;color:#1d5f70;font:13px ui-monospace,SFMono-Regular,Consolas,monospace;text-decoration:none;overflow-wrap:anywhere}.key-status{font-size:12px;white-space:nowrap}.key-status:before{content:"";display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:7px;background:#8b9696}.key-status.online:before{background:#3b8064}.key-actions{display:flex;gap:8px}.key-actions button{font-size:12px;padding:8px 11px}.empty{color:#596c73;font-size:14px;padding:18px 0}@media(max-width:640px){.shell{width:calc(100% - 28px);padding-top:22px}.login-panel{margin-top:42px;padding:23px}.create-form{grid-template-columns:1fr}.key{grid-template-columns:1fr;gap:10px}.key-actions{justify-content:flex-start}}`;

const PANEL_JS = `const $=id=>document.getElementById(id);let csrfToken='';
function notice(text){$('notice').textContent=text||''}
async function call(path,method='GET',body){const headers={};if(method!=='GET'){headers['Content-Type']='application/json';headers['X-Porthop-CSRF']=csrfToken}const response=await fetch(path,{method,headers,credentials:'same-origin',body:body===undefined?undefined:JSON.stringify(body)});let value={};try{value=await response.json()}catch{}if(!response.ok)throw new Error(value.error||'Request failed');return value}
function showPanel(){ $('login-panel').hidden=true;$('keys-panel').hidden=false;$('logout').hidden=false }
function showLogin(){ $('login-panel').hidden=false;$('keys-panel').hidden=true;$('logout').hidden=true;$('issued-key').textContent='';$('issued-key').hidden=true }
function reveal(token,url){const output=$('issued-key');output.textContent='Auth key (shown once): '+token+'\\nStable URL: '+url;output.hidden=false}
async function loadKeys(){const result=await call('/_admin/api/keys');const list=$('key-list');list.replaceChildren();if(!result.keys.length){const empty=document.createElement('p');empty.className='empty';empty.textContent='No keys yet.';list.append(empty);return}for(const key of result.keys){const row=document.createElement('div');row.className='key';const info=document.createElement('div');const label=document.createElement('div');label.className='key-name';label.textContent=key.name;const link=document.createElement('a');link.className='key-url';link.href=key.url;link.textContent=key.url;const status=document.createElement('span');status.className='key-status '+(key.active?'online':'offline');status.textContent=key.active?'Online':'Offline';info.append(label,link,status);const actions=document.createElement('div');actions.className='key-actions';const rotate=document.createElement('button');rotate.className='quiet';rotate.textContent='Rotate';rotate.addEventListener('click',async()=>{if(!confirm('Rotate this key? The old key will disconnect.'))return;try{const result=await call('/_admin/api/keys/'+encodeURIComponent(key.id)+'/rotate','POST',{});reveal(result.token,result.key.url);await loadKeys();notice('Key rotated. Save the new secret now.')}catch(error){notice(error.message)}});const revoke=document.createElement('button');revoke.className='danger';revoke.textContent='Revoke';revoke.addEventListener('click',async()=>{if(!confirm('Revoke this key and release its URL?'))return;try{await call('/_admin/api/keys/'+encodeURIComponent(key.id),'DELETE');$('issued-key').textContent='';$('issued-key').hidden=true;await loadKeys();notice('Key revoked.')}catch(error){notice(error.message)}});actions.append(rotate,revoke);row.append(info,actions);list.append(row)}}
$('login-form').addEventListener('submit',async event=>{event.preventDefault();notice('');try{const response=await fetch('/_admin/api/login',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:$('password').value})});const result=await response.json();if(!response.ok)throw new Error(result.error||'Sign-in failed');csrfToken=result.csrfToken;$('password').value='';showPanel();await loadKeys()}catch(error){notice(error.message)}});
$('create-form').addEventListener('submit',async event=>{event.preventDefault();notice('');$('issued-key').hidden=true;try{const result=await call('/_admin/api/keys','POST',{name:$('key-name').value,subdomain:$('key-subdomain').value});reveal(result.token,result.key.url);$('create-form').reset();await loadKeys();notice('Key created. Save the secret now.')}catch(error){notice(error.message)}});
$('refresh').addEventListener('click',()=>loadKeys().catch(error=>notice(error.message)));
$('logout').addEventListener('click',async()=>{try{await call('/_admin/api/logout','POST',{})}catch{}csrfToken='';showLogin();notice('Signed out.')});
(async()=>{try{const session=await call('/_admin/api/session');if(!session.authenticated){showLogin();return}csrfToken=session.csrfToken;showPanel();await loadKeys()}catch{showLogin()}})();`;
