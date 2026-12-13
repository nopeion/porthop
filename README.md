# porthop, a minimal self-hosted ngrok

[![test](https://github.com/nopeion/porthop/actions/workflows/test.yml/badge.svg)](https://github.com/nopeion/porthop/actions/workflows/test.yml)

One npm package, one dependency (`ws`). A server on your VPS exposes
`*.tunnel.example.com`; a small client on your laptop forwards public HTTPS
traffic to a local port. No TypeScript, no build step, Node 20+.

```
public HTTPS  ─  nginx (TLS)  ─  porthop server 127.0.0.1:8080  ─  ws data sockets  ─  porthop client  ─  localhost
```

## Quick start

You need an Ubuntu 22.04 or 24.04 server with a public IPv4 address and ports
80/443 open, a domain on Cloudflare, and a Cloudflare API token with
**Zone:Read** and **DNS:Edit** for that domain's zone.

**1. On the server**, one command:

```sh
curl -fsSL https://raw.githubusercontent.com/nopeion/porthop/main/deploy/install.sh \
  | sudo bash -s -- --domain tunnel.example.com --email you@example.com
```

It asks for the Cloudflare token without echoing it, then installs Node.js
and porthop under `/opt/porthop`, points `tunnel.example.com` and
`*.tunnel.example.com` at the server, gets a Let's Encrypt wildcard
certificate, sets up Nginx and systemd, and prints your first auth key.

**2. On your computer** (Node.js 20+), with the key it printed:

```sh
npx porthop authtoken <KEY> --server tunnel.example.com
npx porthop http 3000
# → https://k3x9fa.tunnel.example.com  forwarding to  localhost:3000
```

Use `npm install -g porthop` if you prefer a global `porthop` command.

## Running the server

- **Upgrade:** run the same install command again; no options are needed. A
  release that fails its health check is rolled back.
- **Keys:** `sudo porthop keys create --name laptop` prints a new key once;
  `sudo porthop keys list` and `sudo porthop keys revoke <id>` manage them.
  Changes apply within a few seconds, and revoking a key closes its tunnels.
- **Owner panel:** `https://tunnel.example.com/_admin` does the same in a
  browser. Its password is in `/etc/porthop/admin.env`
  (`sudo cat /etc/porthop/admin.env`).
- **Status and logs:** `systemctl status porthop`, `journalctl -u porthop`.
- **Uninstall:** run the install command with `--uninstall` instead of the
  domain. Keys, the admin password and the certificate stay.

Installer options (each also reads an environment variable):

    --domain <host>     PORTHOP_DOMAIN     base domain; tunnels get <name>.<host>
    --email <address>   PORTHOP_EMAIL      Let's Encrypt account email
    --ip <ipv4>         PORTHOP_PUBLIC_IP  address for the DNS records (detected)
    --port <port>       PORTHOP_PORT       local port of the server (8080)
    --package <spec>    PORTHOP_PACKAGE    npm package to install (porthop@latest)
                        PORTHOP_CLOUDFLARE_API_TOKEN  skips the token prompt

**DNS elsewhere than Cloudflare:** create the A records for `tunnel.example.com`
and `*.tunnel.example.com` yourself, put a wildcard certificate for both names
at `/etc/letsencrypt/live/tunnel.example.com/` (`fullchain.pem`,
`privkey.pem`, for example with your DNS provider's certbot plugin), then run
the installer. It skips Cloudflare when the certificate is already there.

**Firewalls:** the installer opens 80/443 in ufw when ufw is active. Cloud
firewalls and security lists (AWS, Oracle Cloud, ...) are yours to open.

It refuses to replace an existing `porthop` service, an Nginx site for the same
domain, or an occupied port, and it refuses Nginx setups that already use a
stream listener on `:443`. Files: `/opt/porthop` (Node.js runtime and
releases), `/var/lib/porthop/tokens.json` (keys), `/etc/porthop` (admin
password and installer state).

`Caddyfile` is an alternative for a dedicated host that has no other web
server. The rest of `deploy/` is the author's push-to-deploy setup for one
existing server; see [deploy/README.md](deploy/README.md).

## Client usage

```sh
porthop authtoken <KEY> --server tunnel.example.com
porthop http 3000
porthop http 3000 --subdomain myapp
porthop http 3000 --subdomain myapp --host-header rewrite --no-inspect
porthop config show
```

- `--subdomain <name>`: requests a fixed subdomain (must match `^[a-z0-9-]{3,32}$`,
  not reserved: `www|api|porthop|admin`, not taken, and allowed for your key).
  Without this option, the key's stable subdomain is used.
- `--host-header rewrite`: rewrites the request's `Host` header to
  `localhost:<port>` before it reaches your local service.
- `--no-inspect`: disables the inspector at `http://127.0.0.1:4040`
  (last 50 requests, method/path/status/duration, auto-refresh).
- The client auto-reconnects with exponential backoff (1s→30s) and
  re-registers the same subdomain.

Each key has a stable subdomain, so its URL survives restarts. Keys made in
the panel or with `porthop keys create` can use only that subdomain; the first
key from the installer (and `--any-subdomain` keys) may also request others.

## Keys file

`/var/lib/porthop/tokens.json` holds the keys (`tokens.example.json` shows the
format). An entry may set `subdomain` (its stable default) and
`allowed_subdomains`; for example `{ "name": "alice", "subdomain": "myapp" }`
always registers `https://myapp.tunnel.example.com` when the client omits
`--subdomain`, and reserves that hostname while the client is offline. The
server reloads the file when it changes.

## Server flags

To run the server yourself instead of through the installer:

    porthop server --domain tunnel.example.com    # required
      --port 8080        public+control listener (behind the TLS proxy)
      --host 127.0.0.1   bind address (loopback behind a proxy)
      --tokens tokens.json   keys file, reloaded on change and on SIGHUP
      --token <t>        repeatable ad-hoc key
      --ask-port 8081    127.0.0.1/_ask for Caddy on_demand_tls (0 disables)
      --scheme http      printed URL scheme override (dev)

`porthop.service` is an example systemd unit for such a setup.

## Local development (no TLS)

```sh
node bin/porthop.js server --domain localhost --scheme http --token devtoken
node bin/porthop.js authtoken devtoken --server localhost:8080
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

    bin/porthop.js       CLI (util.parseArgs)
    src/server.js        server: net listener, head sniffer, proxy, control plane
    src/client.js        client: control channel, data pool, bridge, UI
    src/token-store.js   keys file: load, watch, create, rotate, revoke
    src/admin.js         owner panel at /_admin
    src/cloudflare-dns.js  DNS records for the installer
    src/config.js        ~/.config/porthop/config.json
    src/inspector.js     http://127.0.0.1:4040 (inline HTML)
    src/util.js          shared helpers (ANSI, head parser, pages, tokens)
    deploy/install.sh    one-command server installer
    deploy/              also the author's push-to-deploy setup (deploy/README.md)
    tokens.example.json  keys file format
    Caddyfile            optional TLS for a dedicated host
    porthop.service      example systemd unit for a manual setup

## Development

```sh
npm ci
npm test
```

CI runs the tests on Node 20, 22 and 24 on Linux and Windows, and runs the
installer end to end on Ubuntu 22.04 and 24.04.

## Security

Please report vulnerabilities privately; see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
