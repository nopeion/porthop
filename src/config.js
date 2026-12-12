import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { colorize, ansi } from './util.js';

const CONFIG_DIR = path.join(os.homedir(), '.config', 'porthop');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');

export function configPath() {
  return CONFIG_FILE;
}

export function loadConfig() {
  try {
    const obj = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
  } catch (err) {
    if (err.code !== 'ENOENT') {
      process.stderr.write(
        `${colorize(ansi.yellow, 'warning')}: could not read ${CONFIG_FILE}: ${err.message}\n`,
      );
    }
    return {};
  }
}

// Read-modify-write with tmp+rename so a crash never truncates the config.
export function saveConfig(patch) {
  const cfg = { ...loadConfig(), ...patch };
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') fs.chmodSync(CONFIG_DIR, 0o700);
  const tmp = `${CONFIG_FILE}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  if (process.platform !== 'win32') fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, CONFIG_FILE);
  return cfg;
}

// Accepts pasted values like "https://tunnel.example.com/" and normalizes to
// "tunnel.example.com" (an optional :port is kept for local development).
export function normalizeServerHost(input) {
  let host = String(input ?? '').trim();
  host = host.replace(/^https?:\/\//i, '').replace(/\/+.*$/, '');
  if (!host || /\s/.test(host)) {
    throw new TypeError('server host must be a hostname, optionally with a port');
  }
  let parsed;
  try {
    parsed = new URL(`http://${host}`);
  } catch {
    throw new TypeError('server host must be a hostname, optionally with a port');
  }
  if (!parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new TypeError('server host must be a hostname, optionally with a port');
  }
  if (parsed.port && Number(parsed.port) === 0) {
    throw new TypeError('server port must be between 1 and 65535');
  }
  return host;
}
