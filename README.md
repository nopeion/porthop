# porthop, a minimal self-hosted ngrok

[![test](https://github.com/nopeion/porthop/actions/workflows/test.yml/badge.svg)](https://github.com/nopeion/porthop/actions/workflows/test.yml)

One npm package, one dependency (`ws`). A server on your VPS exposes
`*.tunnel.example.com`; a small client on your laptop forwards public HTTPS
traffic to a local port. No TypeScript, no build step, Node 20+.

```
public HTTPS  ─  nginx (TLS)  ─  porthop server 127.0.0.1:8080  ─  ws data sockets  ─  porthop client  ─  localhost
```

- `porthop server`: runs on the VPS (plain HTTP :8080 behind a TLS-terminating proxy)
- `porthop authtoken <TOKEN>`: stores your token in `~/.config/porthop/config.json`
- `porthop config set-server tunnel.example.com`: stores the server host
- `porthop http 8081`: connects, prints the public URL, forwards to localhost:8081

## 1. DNS setup

Two A records at your DNS provider (Cloudflare in the example), both pointing
at the VPS:

    tunnel.example.com        A     203.0.113.10
    *.tunnel.example.com      A     203.0.113.10

(Add AAAA records too if the VPS has IPv6. Keep Cloudflare in DNS-only mode unless
your proxy is configured for WebSocket upgrades and long-lived connections.)

## 2. Fresh VPS install

The first installer supports Ubuntu 24.04 LTS x86_64. Clone the source checkout,
create DNS A records for the base domain and its wildcard, then run:

```sh
sudo ./deploy/install.sh
```

It requires Node.js 20+, systemd, and DNS records already resolving; inbound ports
80 and 443 must be reachable. It installs Nginx if absent only when those ports
are free. For a wildcard certificate it prompts for a Cloudflare DNS-edit token
unless the certificate already exists. `PORTHOP_DOMAIN`, `PORTHOP_EMAIL` and
`PORTHOP_CLOUDFLARE_API_TOKEN` skip the prompts.
It refuses an existing `porthop` service, conflicting domain, or occupied local
port instead of replacing them. It also refuses Nginx SNI-stream `:443`
layouts.

Tokens live in `/var/lib/porthop/tokens.json` (not in git). A token entry may set
`subdomain` to give that auth token a stable default URL; for example
`{ "name": "alice", "subdomain": "myapp" }` always registers
`https://myapp.tunnel.example.com` when the client omits `--subdomain`.
`subdomain` reserves the stable hostname for that token, including while its
client is offline. The panel migrates the legacy token map to a versioned file
on its first write. `systemctl reload porthop` reloads that file.

The owner panel is at `https://<domain>/_admin`. Its generated password is
stored outside the app checkout in `/etc/porthop/admin.env` (root:porthop,
mode 0640); retrieve it on the VPS with `sudo cat /etc/porthop/admin.env` and
keep it private. The panel lists key labels and URLs, shows a generated key
only once, and supports rotation and revocation.

`Caddyfile` is an alternative for a dedicated host that has no other web
server. Copying it over a shared VPS's web server would take ports 80/443 from
the other sites.

The rest of `deploy/` is the author's push-to-deploy setup for one existing
server; see [deploy/README.md](deploy/README.md). Use `install.sh` for a new
server.

## 3. Client usage

```sh
npm install -g ./              # from the package folder (bin: porthop)

porthop authtoken <TOKEN>
porthop config set-server tunnel.example.com
porthop http 8081
# → https://k3x9fa.tunnel.example.com  forwarding to  localhost:8081

porthop http 3000 --subdomain myapp
porthop http 3000 --subdomain myapp --host-header rewrite --no-inspect
```

- `--subdomain <name>`: requests a fixed subdomain (must match `^[a-z0-9-]{3,32}$`,
  not reserved: `www|api|porthop|admin`, not taken, and allowed for your token).
  Without this option, a token's configured `subdomain` is used; otherwise a
  random subdomain is assigned.
- `--host-header rewrite`: rewrites the request's `Host` header to
  `localhost:<port>` before it reaches your local service.
- `--no-inspect`: disables the inspector at `http://127.0.0.1:4040`
  (last 50 requests, method/path/status/duration, auto-refresh).
- The client auto-reconnects with exponential backoff (1s→30s) and
  re-registers the same subdomain.

## Server flags

    porthop server --domain tunnel.example.com    # required
      --port 8080        public+control listener (behind the TLS proxy)
      --host 127.0.0.1   bind address (loopback on a shared VPS)
      --tokens tokens.json   token file, SIGHUP = reload
      --token <t>        repeatable ad-hoc token
      --ask-port 8081    127.0.0.1/_ask for Caddy on_demand_tls (0 disables)
      --scheme http      printed URL scheme override (dev)

## Local development (no TLS)

```sh
node bin/porthop.js server --domain localhost --scheme http --token devtoken
node bin/porthop.js config set-server localhost:8080
node bin/porthop.js authtoken devtoken
node bin/porthop.js http 3000 --insecure
# → http://k3x9fa.localhost:8080
```

## Architecture (short)

One raw `node:net` listener on :8080 serves both planes. The request head is
buffered until `\r\n\r\n`, then the `Host` header decides: the bare domain is
handed to an internal `http.Server` (via `emit('connection')`) running
`ws` noServer for the `/_control` and `/_data` upgrades; any other host is routed to a
tunnel. The client authenticates once over `/_control`, then keeps 8 idle
WebSockets on `/_data` in a per-tunnel pool; a connection takes one idle
socket (server asks for a replacement with `need_more`), writes the buffered
head into it and pipes both ways. Missing pool socket ⇒ wait 3s ⇒ 503;
dead local service ⇒ 502 ("Local service is not running"); unknown host ⇒
404 ("Tunnel not found"); rate limit 100 new conns/s per tunnel ⇒ 429;
max 5 tunnels per token. Pings run every 20s; closed control sockets
deregister the tunnel and destroy its pool.

## Files

    bin/porthop.js     CLI (util.parseArgs)
    src/server.js      server: net listener, head sniffer, proxy, control plane
    src/client.js      client: control channel, data pool, bridge, UI
    src/config.js      ~/.config/porthop/config.json
    src/inspector.js   http://127.0.0.1:4040 (inline HTML)
    src/util.js        shared helpers (ANSI, head parser, pages, tokens)
    tokens.example.json  token file format
    Caddyfile          optional TLS for a dedicated host (not a shared VPS)
    porthop.service    example systemd unit for a manual install
    deploy/install.sh  fresh VPS installer
    deploy/            the author's push-to-deploy setup (deploy/README.md)

## Development

```sh
npm ci
npm test
```

CI runs the tests on Node 20, 22 and 24, on Linux and Windows.

## Security

Please report vulnerabilities privately; see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
