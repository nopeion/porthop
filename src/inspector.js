import http from 'node:http';
import net from 'node:net';
import process from 'node:process';
import { escapeHtml, fmtDuration, logWarn } from './util.js';

const INSPECTOR_HOST = '127.0.0.1';

// Tiny local UI for the client: shows the last 50 requests and
// auto-refreshes via meta refresh (no external assets, inline HTML only).
export class Inspector {
  constructor(port = 4040) {
    this.port = port;
    this.entries = [];
    this.max = 50;
    this.server = null;
    this.url = null;
  }

  push(entry) {
    this.entries.push(entry);
    if (this.entries.length > this.max) this.entries.shift();
    return entry;
  }

  renderHtml() {
    const rows = [...this.entries].reverse();
    const body = rows.length === 0
      ? '<p style="color:#9ca3af">No requests yet. Open your public URL.</p>'
      : `<table>
<tr><th>time</th><th>method</th><th>path</th><th>status</th><th>duration</th><th>remote</th></tr>
${rows.map((e) => `<tr><td>${e.time}</td><td>${e.method}</td><td>${escapeHtml(e.path)}</td><td>${e.status ?? '…'}</td><td>${e.duration != null ? fmtDuration(e.duration) : '…'}</td><td>${escapeHtml(e.remote ?? '-')}</td></tr>`).join('\n')}
</table>`;
    return [
      '<!doctype html>',
      '<html>',
      '<head>',
      '<meta charset="utf-8">',
      '<meta http-equiv="refresh" content="2">',
      '<title>porthop inspector</title>',
      '<style>',
      'body{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:13px;margin:16px;color:#1c1e21}',
      'h1{font-size:16px;font-weight:600}',
      'table{border-collapse:collapse;width:100%}',
      'th,td{text-align:left;padding:4px 10px 4px 0;border-bottom:1px solid #eceef1;white-space:nowrap;}',
      'td:nth-child(3){overflow:hidden;text-overflow:ellipsis;max-width:380px;}',
      'th{color:#6b7280;font-weight:500;font-size:11px;text-transform:uppercase}',
      'tr:hover td{background:#f7f8fa}',
      '</style>',
      '</head>',
      '<body>',
      `<h1>porthop inspector <span style="color:#9ca3af">last ${this.entries.length} request(s)</span></h1>`,
      body,
      '<p style="color:#9ca3af;margin-top:12px">Auto-refreshes every 2s.</p>',
      '</body>',
      '</html>',
    ].join('\n');
  }

  handle(req, res) {
    if (req.method !== 'GET') {
      res.writeHead(405, { 'Content-Type': 'text/plain' });
      res.end('porthop inspector: GET only');
      return;
    }
    if (req.url === '/' || req.url === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(this.renderHtml());
      return;
    }
    if (req.url === '/json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ requests: [...this.entries].reverse() }, null, 2));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('porthop inspector: use / or /json');
  }

  start(onReady = () => {}) {
    const server = http.createServer((req, res) => this.handle(req, res));
    // Never crash the client because the inspector port is taken.
    server.on('clientError', (err, socket) => socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'));
    server.on('error', (err) => {
      logWarn(`inspector not available on http://${INSPECTOR_HOST}:${this.port} (${err.code ?? err.message})`);
      server.close();
      this.server = null;
      this.url = null;
      onReady(null, err);
    });
    server.listen(this.port, INSPECTOR_HOST, () => {
      const addr = server.address();
      this.port = typeof addr === 'object' && addr ? addr.port : this.port;
      this.url = `http://${net.isIPv6(INSPECTOR_HOST) ? `[${INSPECTOR_HOST}]` : INSPECTOR_HOST}:${this.port}`;
      onReady(this.url, null);
    });
    server.unref();
    this.server = server;
    return this;
  }

  stop() {
    if (this.server) {
      this.server.close();
      this.server = null;
    }
  }
}
