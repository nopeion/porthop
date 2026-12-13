// Points <domain> and *.<domain> at this server with grey-cloud (DNS only)
// A records through the Cloudflare API. Used by deploy/install.sh:
//
//   CLOUDFLARE_API_TOKEN=... PORTHOP_DOMAIN=tunnel.example.com node src/cloudflare-dns.js
//
// PORTHOP_PUBLIC_IP overrides the detected IPv4 address. The token needs
// Zone:Read and DNS:Edit on the zone that holds the domain.
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const DEFAULT_API = 'https://api.cloudflare.com/client/v4';
const IPV4_RE = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

export async function pointDomainAtServer({ token, domain, ip, apiBase = DEFAULT_API, log = () => {} }) {
  if (!token) throw new Error('a Cloudflare API token is required');
  if (!IPV4_RE.test(ip ?? '')) throw new Error(`"${ip}" is not an IPv4 address`);
  const api = (path, init = {}) => cloudflare(apiBase, token, path, init);

  const zone = await findZone(api, domain);
  const changes = [];
  for (const name of [domain, `*.${domain}`]) {
    const query = `type=A&name=${encodeURIComponent(name).replace(/\*/g, '%2A')}`;
    const existing = await api(`/zones/${zone.id}/dns_records?${query}`);
    const body = { type: 'A', name, content: ip, ttl: 1, proxied: false };
    if (existing.length === 0) {
      await api(`/zones/${zone.id}/dns_records`, { method: 'POST', body });
      changes.push(`created A ${name} -> ${ip}`);
    } else if (existing[0].content !== ip || existing[0].proxied) {
      await api(`/zones/${zone.id}/dns_records/${existing[0].id}`, { method: 'PUT', body });
      changes.push(`updated A ${name} -> ${ip}`);
    } else {
      changes.push(`A ${name} already points at ${ip}`);
    }
    const aaaa = await api(`/zones/${zone.id}/dns_records?${query.replace('type=A', 'type=AAAA')}`);
    if (aaaa.length > 0) {
      changes.push(`warning: ${name} also has an AAAA record (${aaaa[0].content}); make sure it reaches this server or remove it`);
    }
  }
  for (const line of changes) log(line);
  return { zone: zone.name, changes };
}

// tunnel.example.com may live in the zone example.com (or deeper names in a
// longer zone), so try each parent until Cloudflare knows one.
async function findZone(api, domain) {
  const labels = domain.split('.');
  for (let i = 0; i < labels.length - 1; i += 1) {
    const candidate = labels.slice(i).join('.');
    const zones = await api(`/zones?name=${encodeURIComponent(candidate)}`);
    if (zones.length > 0) return { id: zones[0].id, name: zones[0].name };
  }
  throw new Error(`no Cloudflare zone found for ${domain}; is the domain on this Cloudflare account and can the token read it?`);
}

async function cloudflare(apiBase, token, path, { method = 'GET', body } = {}) {
  const response = await fetch(`${apiBase}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  let payload = {};
  try {
    payload = await response.json();
  } catch {
    /* reported below */
  }
  if (!response.ok || payload.success !== true) {
    const detail = (payload.errors ?? []).map((error) => error.message).join('; ') || `HTTP ${response.status}`;
    const hint = response.status === 403 || response.status === 401
      ? ' (the token needs Zone:Read and DNS:Edit for this zone)'
      : '';
    throw new Error(`Cloudflare ${method} ${path.split('?')[0]} failed: ${detail}${hint}`);
  }
  return payload.result;
}

export async function detectPublicIPv4() {
  const response = await fetch('https://1.1.1.1/cdn-cgi/trace', { signal: AbortSignal.timeout(10_000) });
  const text = await response.text();
  const ip = /^ip=(.+)$/m.exec(text)?.[1]?.trim();
  if (!IPV4_RE.test(ip ?? '')) throw new Error('could not detect this server\'s public IPv4 address; pass --ip');
  return ip;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const ip = process.env.PORTHOP_PUBLIC_IP || await detectPublicIPv4();
    await pointDomainAtServer({
      token: process.env.CLOUDFLARE_API_TOKEN,
      domain: process.env.PORTHOP_DOMAIN,
      ip,
      apiBase: process.env.CLOUDFLARE_API_BASE || DEFAULT_API,
      log: (line) => process.stdout.write(`${line}\n`),
    });
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}
