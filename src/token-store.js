import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { RESERVED_SUBDOMAINS, SUBDOMAIN_RE, isValidSubdomain, tokensMatch } from './util.js';
import { ansi, colorize, logError, logInfo, logWarn } from './util.js';

export class TokenStore {
  constructor(filePath, cliTokens = [], { quiet = false } = {}) {
    this.filePath = filePath;
    this.quiet = quiet;
    this.cli = new Map();
    for (const token of cliTokens) this.cli.set(token, { name: 'cli' });
    this.fileMap = null;
    // Signature (mtime, size, inode) of the file version last read, good or
    // bad, so a broken file is reported once rather than on every lookup.
    this.seenSignature = '';
    this.watcher = null;
    this.listeners = new Set();
    this.reload();
  }

  // fn runs after every reload of the file, whatever triggered it.
  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  info(message) {
    if (!this.quiet) logInfo(colorize(ansi.gray, message));
  }

  normalize(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    let values = raw;
    if (Object.hasOwn(raw, 'schema_version')) {
      if (raw.schema_version !== 1 || !raw.tokens || typeof raw.tokens !== 'object' || Array.isArray(raw.tokens)) return null;
      values = raw.tokens;
    }

    const out = new Map();
    const claimed = new Set();
    for (const [token, meta] of Object.entries(values)) {
      if (typeof token !== 'string' || token.length === 0 || !meta || typeof meta !== 'object' || Array.isArray(meta)) return null;
      const subdomain = typeof meta.subdomain === 'string' ? meta.subdomain.toLowerCase().trim() : undefined;
      if (subdomain !== undefined && !isValidSubdomain(subdomain)) return null;
      if (subdomain && claimed.has(subdomain)) return null;
      if (subdomain) claimed.add(subdomain);
      const allowedSubdomains = Array.isArray(meta.allowed_subdomains)
        ? meta.allowed_subdomains.filter((value) =>
          typeof value === 'string' && SUBDOMAIN_RE.test(value) && !RESERVED_SUBDOMAINS.has(value),
        )
        : undefined;
      const id = typeof meta.id === 'string' && /^[a-f0-9-]{16,64}$/i.test(meta.id)
        ? meta.id
        : crypto.createHash('sha256').update(token).digest('hex').slice(0, 24);
      out.set(token, {
        id,
        name: typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim() : 'unnamed',
        subdomain,
        allowed_subdomains: allowedSubdomains,
        createdAt: typeof meta.createdAt === 'string' ? meta.createdAt : undefined,
      });
    }
    return out;
  }

  reload({ quiet = this.quiet } = {}) {
    if (!this.filePath) return;
    let stat = null;
    try {
      stat = fs.statSync(this.filePath);
      this.seenSignature = signature(stat);
      const normalized = this.normalize(JSON.parse(fs.readFileSync(this.filePath, 'utf8')));
      if (!normalized) throw new TypeError('invalid token document or duplicate stable subdomain');
      this.fileMap = normalized;
      if (!quiet) logInfo(colorize(ansi.gray, `tokens: ${normalized.size} token(s) from ${this.filePath}`));
    } catch (error) {
      if (error.code === 'ENOENT') {
        if (!quiet) logWarn(`tokens file ${this.filePath} not found; only --token flag tokens work`);
        this.seenSignature = '';
        this.fileMap = null;
      } else {
        logError(`tokens file ${this.filePath} unreadable (${error.message}); keeping previous tokens`);
        return;
      }
    }
    for (const fn of this.listeners) fn();
  }

  // Cheap enough for every unknown key: a stat, and a read only when the file
  // changed. A key added a moment ago then works on its first attempt.
  reloadIfChanged() {
    if (!this.filePath) return false;
    let current = '';
    try {
      current = signature(fs.statSync(this.filePath));
    } catch {
      current = '';
    }
    if (current === this.seenSignature) return false;
    this.reload({ quiet: true });
    return true;
  }

  // Picks up edits made outside this process (the `porthop keys` command, a
  // text editor) without a restart or SIGHUP. Listeners run after a reload.
  watch(intervalMs = 2000) {
    if (!this.filePath || this.watcher) return;
    this.watcher = fs.watchFile(this.filePath, { interval: intervalMs, persistent: false }, (current) => {
      if (signature(current) === this.seenSignature) return;
      this.reload();
    });
  }

  unwatch() {
    if (!this.watcher) return;
    fs.unwatchFile(this.filePath);
    this.watcher = null;
  }

  isReservedForOtherToken(token, subdomain) {
    for (const map of [this.fileMap, this.cli]) {
      if (!map) continue;
      for (const [owner, entry] of map) {
        if (entry.subdomain === subdomain && !tokensMatch(token, owner)) return true;
      }
    }
    return false;
  }

  static findIn(map, token) {
    if (!map) return null;
    for (const key of map.keys()) {
      if (tokensMatch(token, key)) return map.get(key);
    }
    return null;
  }

  find(token, { reload = true } = {}) {
    if (typeof token !== 'string' || token.length === 0) return null;
    const found = TokenStore.findIn(this.fileMap, token) ?? TokenStore.findIn(this.cli, token);
    if (found || !reload || !this.reloadIfChanged()) return found;
    return TokenStore.findIn(this.fileMap, token) ?? TokenStore.findIn(this.cli, token);
  }

  list() {
    return [...(this.fileMap ?? new Map()).values()].map(({ id, name, subdomain, allowed_subdomains: allowed, createdAt }) => ({
      id,
      name,
      subdomain,
      anySubdomain: allowed === undefined,
      createdAt,
    }));
  }

  // anySubdomain keeps `subdomain` as the token's stable default but lets the
  // client request any other free subdomain too; otherwise the token is
  // limited to its stable subdomain.
  create({ name, subdomain, anySubdomain = false }) {
    if (!this.filePath) throw new Error('token file is not configured');
    this.reload({ quiet: true });
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 80) throw new TypeError('name must be 1-80 characters');
    if (!isValidSubdomain(subdomain)) throw new TypeError('invalid stable subdomain');
    if (this.isReservedForOtherToken('', subdomain)) throw new Error('stable subdomain is already reserved');

    const token = crypto.randomBytes(32).toString('hex');
    const entry = {
      id: crypto.randomUUID(),
      name: name.trim(),
      subdomain,
      allowed_subdomains: anySubdomain ? undefined : [subdomain],
      createdAt: new Date().toISOString(),
    };
    const next = new Map(this.fileMap ?? []);
    next.set(token, entry);
    this.persist(next);
    return { ...entry, token };
  }

  rotate(id) {
    this.reload({ quiet: true });
    const current = this.findFileEntry(id);
    if (!current) return null;
    const [oldToken, entry] = current;
    const token = crypto.randomBytes(32).toString('hex');
    const next = new Map(this.fileMap);
    next.delete(oldToken);
    next.set(token, entry);
    this.persist(next);
    return { ...entry, token, previousToken: oldToken };
  }

  revoke(id) {
    this.reload({ quiet: true });
    const current = this.findFileEntry(id);
    if (!current) return null;
    const [token] = current;
    const next = new Map(this.fileMap);
    next.delete(token);
    this.persist(next);
    return token;
  }

  findFileEntry(id) {
    if (!this.fileMap) return null;
    for (const [token, entry] of this.fileMap) {
      if (entry.id === id) return [token, entry];
    }
    return null;
  }

  persist(next) {
    const normalized = this.normalize(Object.fromEntries(next));
    if (!normalized) throw new TypeError('token update would create an invalid token file');
    const directory = path.dirname(this.filePath);
    const tempPath = `${this.filePath}.tmp-${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
    const document = JSON.stringify({ schema_version: 1, tokens: Object.fromEntries(normalized) }, null, 2) + '\n';
    const owner = ownerToKeep(this.filePath, directory);
    let fd;
    try {
      fd = fs.openSync(tempPath, 'wx', 0o600);
      fs.writeFileSync(fd, document);
      fs.fsyncSync(fd);
      if (owner) fs.fchownSync(fd, owner.uid, owner.gid);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(tempPath, this.filePath);
      this.fileMap = normalized;
      this.seenSignature = signature(fs.statSync(this.filePath));
    } catch (error) {
      if (fd !== undefined) fs.closeSync(fd);
      try { fs.unlinkSync(tempPath); } catch {}
      throw error;
    }
    if (process.platform !== 'win32') {
      try {
        const dirFd = fs.openSync(directory, 'r');
        try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
      } catch (error) {
        logWarn(`token directory sync failed (${error.message})`);
      }
    }
    this.info(`tokens: ${normalized.size} token(s) updated`);
  }
}

// Every save renames a new file into place, so the inode changes even when
// two saves land within the same mtime tick.
function signature(stat) {
  return `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
}

// When root edits the file (for example `sudo porthop keys create`), keep the
// owner the server runs as, so it can still read the 0600 file afterwards.
function ownerToKeep(filePath, directory) {
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) return null;
  for (const candidate of [filePath, directory]) {
    try {
      const { uid, gid } = fs.statSync(candidate);
      return { uid, gid };
    } catch {
      /* try the next candidate */
    }
  }
  return null;
}
