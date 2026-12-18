// The pages porthop shows to people: error pages on tunnel addresses, the
// landing page on the bare domain, and the look shared with the owner panel,
// the inspector and `porthop serve`. Plain HTML and one stylesheet, light and
// dark, no scripts and no external assets.

export const BASE_CSS = `:root{color-scheme:light dark;--bg:#fafafa;--fg:#0a0a0a;--muted:#6b6b6b;--line:#e6e6e6;--soft:#f0f0f0;--accent:#0a0a0a;--accent-fg:#fafafa;--ok:#15803d;--bad:#c62828;--sans:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;--mono:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,monospace}
@media (prefers-color-scheme:dark){:root{--bg:#0b0b0b;--fg:#ededed;--muted:#9a9a9a;--line:#262626;--soft:#171717;--accent:#ededed;--accent-fg:#0b0b0b;--ok:#4ade80;--bad:#f87171}}
*{box-sizing:border-box}
html,body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.55 var(--sans);-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}
a{color:inherit;text-decoration-color:var(--line);text-underline-offset:3px}
a:hover{text-decoration-color:currentColor}
code,pre{font-family:var(--mono);font-size:13px}
code{background:var(--soft);border:1px solid var(--line);border-radius:5px;padding:1px 6px;white-space:nowrap}
h1{font-size:22px;line-height:1.3;font-weight:600;letter-spacing:-.015em;margin:0 0 8px}
p{margin:0}
.muted{color:var(--muted)}
.mark{display:inline-flex;align-items:center;gap:9px;font:600 14px var(--mono);letter-spacing:-.01em;color:var(--fg);text-decoration:none}
.mark::before{content:"";width:9px;height:9px;border-radius:2px;background:var(--fg)}
button,input{font:inherit;color:inherit}
button{cursor:pointer;border:1px solid var(--accent);background:var(--accent);color:var(--accent-fg);border-radius:6px;padding:7px 14px;font-size:14px;font-weight:500}
button:hover{opacity:.88}
button.quiet{background:transparent;color:var(--fg);border-color:var(--line)}
button.quiet:hover{background:var(--soft);opacity:1}
button.danger{background:transparent;color:var(--bad);border-color:var(--line)}
button:disabled{opacity:.45;cursor:default}
button:focus-visible,input:focus-visible,a:focus-visible{outline:2px solid var(--fg);outline-offset:2px}
input{background:var(--bg);border:1px solid var(--line);border-radius:6px;padding:8px 10px;min-width:0}
input:focus{border-color:var(--muted);outline:none}`;

const NOTICE_CSS = `.page{min-height:100vh;display:grid;place-items:center;padding:32px 24px}
.notice{width:100%;max-width:440px}
.status{font:500 13px var(--mono);color:var(--muted);margin:40px 0 10px}
.notice>h1:nth-child(2){margin-top:40px}
.notice>p{color:var(--muted)}
.hint{margin-top:24px;padding-top:18px;border-top:1px solid var(--line);font-size:14px;color:var(--muted)}
.notice pre{margin:24px 0 0;padding:14px 16px;background:var(--soft);border:1px solid var(--line);border-radius:8px;overflow-x:auto;line-height:1.7}
.notice .foot{margin-top:14px;font-size:14px}`;

export function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

// A whole HTML document. `body` is trusted markup; escape what goes into it.
export function document({ title, body, css = '' }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>${BASE_CSS}
${NOTICE_CSS}${css}</style>
</head>
<body>
${body}
</body>
</html>
`;
}

// A short page: what happened, and what to do about it.
export function noticePage({ status, title, text, hint, extra }) {
  return document({
    title: `${title} · porthop`,
    body: `<main class="page"><div class="notice">
<span class="mark">porthop</span>
${status ? `<p class="status">${status}</p>
` : ''}<h1>${escapeHtml(title)}</h1>
<p>${text}</p>
${extra ?? ''}${hint ? `<p class="hint">${hint}</p>` : ''}
</div></main>`,
  });
}

export const PAGE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

// A complete HTTP/1.1 response for writing straight onto a socket.
export function rawPageResponse(status, reason, html, extraHeaders = []) {
  const body = Buffer.from(html);
  const head = [
    `HTTP/1.1 ${status} ${reason}`,
    ...Object.entries(PAGE_HEADERS).map(([name, value]) => `${name}: ${value}`),
    `Content-Length: ${body.length}`,
    ...extraHeaders,
    'Connection: close',
    '',
    '',
  ].join('\r\n');
  return Buffer.concat([Buffer.from(head), body]);
}

const code = (text) => `<code>${escapeHtml(text)}</code>`;

// The bare domain's home page.
export function landingPage(domain) {
  return noticePage({
    title: domain,
    text: 'Public HTTPS addresses for apps running on your computer.',
    extra: `<pre>npx porthop authtoken &lt;key&gt; --server ${escapeHtml(domain)}
npx porthop 3000</pre>
<p class="foot muted">You need a key from the owner of this server. <a href="https://github.com/nopeion/porthop">About porthop</a></p>`,
  });
}

export const pages = {
  notFound: (host) => noticePage({
    status: '404',
    title: 'No tunnel here',
    text: `${code(host || 'This address')} is not connected right now.`,
    hint: `If this is your address, start it with ${code('porthop <port>')}.`,
  }),
  pageNotFound: () => noticePage({
    status: '404',
    title: 'Page not found',
    text: 'There is nothing at this address.',
  }),
  badGateway: () => noticePage({
    status: '502',
    title: 'The app is not responding',
    text: 'The tunnel is up, but nothing answered on the local port.',
    hint: 'If this is your tunnel, check that the app is running on the port you gave porthop.',
  }),
  sessionEnded: () => noticePage({
    status: '502',
    title: 'The tunnel closed',
    text: 'The tunnel disconnected while this request was in progress. Try again in a moment.',
  }),
  unavailable: () => noticePage({
    status: '503',
    title: 'Busy right now',
    text: 'No connection to the app was free. Try again in a moment.',
  }),
  tooMany: () => noticePage({
    status: '429',
    title: 'Too many requests',
    text: 'This address is getting more requests than it allows. Try again in a moment.',
  }),
  authRequired: () => noticePage({
    status: '401',
    title: 'Sign in required',
    text: 'This tunnel is protected with a user name and password.',
  }),
  forbidden: () => noticePage({
    status: '403',
    title: 'Access restricted',
    text: 'This tunnel only accepts visitors from approved addresses.',
  }),
  badRequest: () => noticePage({
    status: '400',
    title: 'Bad request',
    text: 'The request could not be read.',
  }),
  tooLarge: () => noticePage({
    status: '431',
    title: 'Request headers too large',
    text: 'The request headers are larger than 32 KiB.',
  }),
  timeout: () => noticePage({
    status: '408',
    title: 'Request timed out',
    text: 'The request did not arrive in time.',
  }),
  serverError: () => noticePage({
    status: '500',
    title: 'Something went wrong',
    text: 'The request could not be completed.',
  }),
};
