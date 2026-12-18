// `porthop serve <folder>`: a small static file server on 127.0.0.1 for the
// tunnel to forward to. Hidden files and folders (names starting with a dot,
// such as .env or .git) are never served, and nothing outside the folder is
// reachable, symbolic links included.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { document, escapeHtml, pages, PAGE_HEADERS } from './pages.js';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.pdf': 'application/pdf',
  '.wasm': 'application/wasm',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.zip': 'application/zip',
};

const LISTING_CSS = `.files{max-width:720px;margin:0 auto;padding:40px 24px 80px}
.files h1{margin:28px 0 20px;font:600 18px var(--mono);overflow-wrap:anywhere}
.files ul{list-style:none;margin:0;padding:0;border-top:1px solid var(--line)}
.files li{display:flex;justify-content:space-between;gap:16px;padding:10px 0;border-bottom:1px solid var(--line);font:14px var(--mono)}
.files a{text-decoration:none;overflow-wrap:anywhere}
.files a:hover{text-decoration:underline}
.files .size{color:var(--muted);white-space:nowrap}
.files .empty{color:var(--muted);font-family:var(--sans)}`;

export async function startStaticServer(folder) {
  // The same realpath as resolveInside() below: on Windows the JS and native
  // versions expand short names (C:\Users\RUNNER~1) differently.
  let root;
  try {
    root = await fs.promises.realpath(path.resolve(folder));
  } catch {
    throw new TypeError(`${folder} does not exist`);
  }
  if (!(await fs.promises.stat(root)).isDirectory()) throw new TypeError(`${folder} is not a folder`);

  const server = http.createServer((req, res) => {
    handle(root, req, res).catch(() => {
      if (!res.headersSent) send(res, 500, pages.serverError());
      else res.destroy();
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({ root, port: server.address().port, close: () => server.close() });
    });
  });
}

async function handle(root, req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Only GET and HEAD are supported.\n');
    return;
  }
  const url = new URL(req.url, 'http://serve.invalid');
  let segments;
  try {
    segments = decodeURIComponent(url.pathname).split('/').filter(Boolean);
  } catch {
    send(res, 400, pages.badRequest());
    return;
  }
  // Dotfiles, "..", and anything a Windows path could read as a drive,
  // stream or separator.
  if (segments.some((part) => part.startsWith('.') || /[\\:\0]/.test(part))) {
    send(res, 404, pages.pageNotFound());
    return;
  }

  const target = await resolveInside(root, path.join(root, ...segments));
  if (!target) {
    send(res, 404, pages.pageNotFound());
    return;
  }
  if (target.stat.isDirectory()) {
    if (!url.pathname.endsWith('/')) {
      res.writeHead(301, { Location: `${url.pathname}/${url.search}` });
      res.end();
      return;
    }
    const index = await resolveInside(root, path.join(target.path, 'index.html'));
    if (index?.stat.isFile()) {
      sendFile(req, res, index);
      return;
    }
    send(res, 200, await listing(root, target.path, url.pathname));
    return;
  }
  if (!target.stat.isFile()) {
    send(res, 404, pages.pageNotFound());
    return;
  }
  sendFile(req, res, target);
}

// The real path and its stat, only when it stays inside root.
async function resolveInside(root, candidate) {
  try {
    const real = await fs.promises.realpath(candidate);
    if (real !== root && !real.startsWith(root.endsWith(path.sep) ? root : root + path.sep)) return null;
    return { path: real, stat: await fs.promises.stat(real) };
  } catch {
    return null;
  }
}

function sendFile(req, res, file) {
  const modified = file.stat.mtime.toUTCString();
  if (req.headers['if-modified-since'] === modified) {
    res.writeHead(304);
    res.end();
    return;
  }
  res.writeHead(200, {
    'Content-Type': TYPES[path.extname(file.path).toLowerCase()] ?? 'application/octet-stream',
    'Content-Length': file.stat.size,
    'Last-Modified': modified,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = fs.createReadStream(file.path);
  res.once('close', () => stream.destroy());
  stream.on('error', () => res.destroy()).pipe(res);
}

async function listing(root, directory, urlPath) {
  const names = (await fs.promises.readdir(directory)).filter((name) => !name.startsWith('.'));
  const items = [];
  for (const name of names) {
    const resolved = await resolveInside(root, path.join(directory, name));
    if (!resolved) continue;
    const isDir = resolved.stat.isDirectory();
    if (!isDir && !resolved.stat.isFile()) continue;
    items.push({ name, isDir, size: isDir ? '' : formatSize(resolved.stat.size) });
  }
  items.sort((a, b) => (Number(b.isDir) - Number(a.isDir)) || a.name.localeCompare(b.name));
  const rows = items.map(({ name, isDir, size }) => {
    const label = `${name}${isDir ? '/' : ''}`;
    const href = encodeURIComponent(name) + (isDir ? '/' : '');
    return `<li><a href="${escapeHtml(href)}">${escapeHtml(label)}</a><span class="size">${size}</span></li>`;
  });
  const up = urlPath === '/' ? '' : '<li><a href="../">../</a><span class="size"></span></li>';
  return document({
    title: `${urlPath} · porthop`,
    css: LISTING_CSS,
    body: `<main class="files"><span class="mark">porthop</span>
<h1>${escapeHtml(urlPath)}</h1>
<ul>${up}${rows.join('') || '<li class="empty">This folder is empty.</li>'}</ul></main>`,
  });
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

function send(res, status, html) {
  res.writeHead(status, PAGE_HEADERS);
  res.end(html);
}
