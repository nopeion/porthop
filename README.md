# porthop, a minimal self-hosted ngrok

[![test](https://github.com/nopeion/porthop/actions/workflows/test.yml/badge.svg)](https://github.com/nopeion/porthop/actions/workflows/test.yml)
[![npm](https://img.shields.io/npm/v/porthop)](https://www.npmjs.com/package/porthop)

One npm package, one dependency (`ws`). A server on your VPS exposes
`*.tunnel.example.com`; a small client on your laptop forwards public HTTPS
traffic to a local port. No TypeScript, no build step, Node 20+.

```
public HTTPS  ─  nginx (TLS)  ─  porthop server 127.0.0.1:8080  ─  ws data sockets  ─  porthop client  ─  localhost
```

## Quick start

You need a server running Ubuntu 22.04 or newer or Debian 12 or newer, with
a public IPv4 address and ports 80/443 open, a domain on Cloudflare, and a
Cloudflare API token with **Zone:Read** and **DNS:Edit** for that domain's
zone.

**1. On the server**, one command:

```sh
curl -fsSL https://raw.githubusercontent.com/nopeion/porthop/main/deploy/install.sh \
  | sudo bash -s -- --domain tunnel.example.com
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

## Client usage

```sh
porthop http 3000                         # localhost:3000, over IPv4 or IPv6
porthop http 3000 --subdomain myapp       # https://myapp.tunnel.example.com
porthop http 192.168.1.20:8080            # another machine on your network
porthop http https://localhost:8443       # a local HTTPS service
porthop http 3000 --basic-auth ann:s3cret # visitors must sign in
porthop config show
```

- `--subdomain <name>` asks for a fixed subdomain (3-32 characters from
  `a-z`, `0-9` and `-`; not `www`, `api`, `porthop` or `admin`). Without it,
  the key's stable subdomain is used.
- `--basic-auth user:password` makes visitors sign in. The server checks the
  password and removes the `Authorization` header before forwarding, so your
  app never sees it. `PORTHOP_BASIC_AUTH=user:password` does the same and
  keeps the password out of the process list.
- `--host-header rewrite` sends your app `Host: localhost:3000` (or the
  target's host) instead of the public host name.
- `https://` targets are reached over TLS without checking their certificate,
  since local services usually use self-signed ones.
- `--no-inspect` turns off the inspector at <http://127.0.0.1:4040> (4041
  and up when 4040 is taken). It shows the last 100 requests with their
  headers and bodies, and can replay one against your app.
- The client reconnects on its own with exponential backoff (1s up to 30s),
  also after a sleep or a network change, and keeps its subdomain. It stops
  with a clear message when the server rejects its key or a subdomain it can
  never get.

Each key has a stable subdomain, so its URL survives restarts. Keys made in
the panel or with `porthop keys create` can use only that subdomain unless
they were made with "other subdomains" allowed (`--any-subdomain`); the
installer's first key is such a key.

## Running the server

- **Upgrade:** run the same install command again; no options are needed. A
  release that fails its health check is rolled back.
- **Keys:** `sudo porthop keys create --name laptop` prints a new key once;
  `sudo porthop keys list` and `sudo porthop keys revoke <id>` manage them.
  A new key works at once, and revoking a key closes its tunnels.
- **Owner panel:** `https://tunnel.example.com/_admin` manages keys in a
  browser and shows which tunnels are live. Its password is in
  `/etc/porthop/admin.env` (`sudo cat /etc/porthop/admin.env`).
- **Status and logs:** `systemctl status porthop`, `journalctl -u porthop`.
- **Uninstall:** run the install command with `--uninstall` instead of the
  domain. Keys, the admin password and the certificate stay.

Installer options (each also reads an environment variable):

    --domain <host>     PORTHOP_DOMAIN     base domain; tunnels get <name>.<host>
    --email <address>   PORTHOP_EMAIL      Let's Encrypt account email (optional)
    --ip <ipv4>         PORTHOP_PUBLIC_IP  address for the DNS records (detected)
    --port <port>       PORTHOP_PORT       local port of the server (8080)
    --package <spec>    PORTHOP_PACKAGE    npm package to install (porthop@latest)
                        PORTHOP_CLOUDFLARE_API_TOKEN  skips the token prompt

CI runs the installer end to end on Ubuntu 22.04, 24.04 and 26.04 (x64) and
24.04 (arm64) on every push. Debian 12 and newer are supported but not
covered by CI.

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

## Troubleshooting

| You see | Meaning |
| --- | --- |
| `502 Local service is not running` | The client could not connect to your app. Is it running on that port? |
| `404 Tunnel not found` | No client is connected for that subdomain right now. |
| `401` in the browser | The tunnel was started with `--basic-auth`. |
| `rejected this auth key (HTTP 401)` | The key is wrong or was revoked. Get a new one and run `porthop authtoken`. |
| `answered HTTP 404 ... is it the base domain` | `--server` points at something else, such as a tunnel's own subdomain. |
| `already served by another running client` | Another `porthop http` with the same key holds that subdomain. |
| `server unavailable (HTTP 502)`, retrying | The server is restarting or down; the client keeps trying. |
| Inspector on 4041 instead of 4040 | Another program (or another porthop) uses 4040. |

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
node bin/porthop.js server --domain localhost:8080 --scheme http --token devtoken
node bin/porthop.js authtoken devtoken --server localhost:8080
node bin/porthop.js http 3000 --insecure
# → http://k3x9fa.localhost:8080
```

## Architecture (short)

One raw `node:net` listener on :8080 serves both planes. The request head is
buffered until `\r\n\r\n`, then the `Host` header decides: the bare domain is
handed to an internal `http.Server` (via `emit('connection')`) running `ws`
noServer for the `/_control` and `/_data` upgrades; any other host is routed
to a tunnel. The client authenticates once over `/_control`, then keeps 8 idle
WebSockets on `/_data` in a per-tunnel pool.

A public connection takes one idle socket (the server asks for a replacement
with `need_more`) and carries exactly one request into it: the server counts
the request body (`Content-Length` or chunked), forwards the head with
`Connection: close`, and drops anything after the request, so a proxy that
reuses connections cannot mix two visitors in one tunnel. WebSocket upgrades
become a raw byte stream once the app answers `101`. Heads that could be read
two ways are refused with 400.

Missing pool socket ⇒ wait 3s ⇒ 503; dead local service ⇒ 502 ("Local
service is not running"); unknown host ⇒ 404 ("Tunnel not found"); rate limit
100 new connections/s per tunnel ⇒ 429; at most 5 tunnels per key. The server
pings every 20s; a control socket that misses two pings deregisters its tunnel,
and a pooled socket that misses one is replaced. The client reconnects when it
hears no ping for 45s, and a new session of the same key takes over a
subdomain whose old session no longer answers.

## Files

    bin/porthop.js       CLI (util.parseArgs)
    src/server.js        server: net listener, head sniffer, proxy, control plane
    src/client.js        client: control channel, data pool, bridge, UI
    src/token-store.js   keys file: load, watch, create, rotate, revoke
    src/admin.js         owner panel at /_admin
    src/cloudflare-dns.js  DNS records for the installer
    src/config.js        ~/.config/porthop/config.json
    src/inspector.js     http://127.0.0.1:4040
    src/util.js          shared helpers (ANSI, HTTP framing, pages, tokens)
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

CI runs the tests on Node 20, 22, 24 and 26 on Linux and Windows, and the
installer end to end on Ubuntu. See [CONTRIBUTING.md](CONTRIBUTING.md) and
[CHANGELOG.md](CHANGELOG.md).

## Security

Please report vulnerabilities privately; see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
