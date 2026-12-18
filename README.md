<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./.github/logo-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./.github/logo-light.svg" />
  <img src="./.github/logo-light.svg" alt="porthop" height="54" />
</picture>

[![npm version](https://img.shields.io/npm/v/porthop?style=flat-square&color=10b981)](https://www.npmjs.com/package/porthop)
[![npm downloads](https://img.shields.io/npm/dm/porthop?style=flat-square&color=0ea5e9)](https://www.npmjs.com/package/porthop)
[![dependencies](https://img.shields.io/badge/dependencies-1_(ws)-brightgreen?style=flat-square)](https://www.npmjs.com/package/porthop?activeTab=dependencies)
[![CI](https://img.shields.io/github/actions/workflow/status/nopeion/porthop/test.yml?branch=main&style=flat-square&label=CI)](https://github.com/nopeion/porthop/actions/workflows/test.yml)
[![Node.js](https://img.shields.io/node/v/porthop?style=flat-square)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-yellow?style=flat-square)](https://github.com/nopeion/porthop/blob/main/LICENSE)

> Share a local app over HTTPS from your own server. porthop is a small, self-hosted alternative to ngrok: a server on your VPS, one command on your computer, and a single runtime dependency (`ws`).

```sh
npx porthop 3000
# https://myapp.tunnel.example.com  ->  localhost:3000
```

- Stable HTTPS addresses under your own domain
- WebSockets, uploads and streamed responses
- Per-tunnel password (`--basic-auth`) and IP allowlist (`--allow-ip`)
- Tunnels that close on their own (`--ttl 2h`)
- Folder sharing with `porthop serve`
- A local inspector with request details, replay and copy as cURL
- An owner panel for keys
- A one-command server install with automatic HTTPS

## Quick start

**On the server.** You need Ubuntu 22.04 or newer (or Debian 12 or newer)
with a public IPv4 address and ports 80 and 443 open, a domain on Cloudflare,
and a Cloudflare API token with **Zone:Read** and **DNS:Edit** for that
domain.

```sh
curl -fsSL https://raw.githubusercontent.com/nopeion/porthop/main/deploy/install.sh \
  | sudo bash -s -- --domain tunnel.example.com
```

The installer asks for the token, points `tunnel.example.com` and
`*.tunnel.example.com` at the server, gets a wildcard certificate from Let's
Encrypt, sets up Nginx and systemd, and prints your first key.

**On your computer** (Node.js 20 or newer):

```sh
npx porthop authtoken <key> --server tunnel.example.com
npx porthop 3000
```

porthop prints the public address and copies it to the clipboard. Install it
with `npm install -g porthop` to drop the `npx`.

## Usage

```sh
porthop 3000                          # same as: porthop http 3000
porthop http 192.168.1.20:8080        # another machine on your network
porthop http https://localhost:8443   # a local HTTPS service
porthop serve ./dist                  # share a folder
porthop config show                   # server and key in use
```

| Option | Effect |
| --- | --- |
| `--subdomain <name>` | Ask for this subdomain. |
| `--basic-auth <user:password>` | Ask visitors for a password. `PORTHOP_BASIC_AUTH` does the same and keeps it out of the process list. |
| `--allow-ip <list>` | Accept only these addresses or ranges, for example `203.0.113.7,10.0.0.0/8`. |
| `--ttl <duration>` | Close the tunnel after `30m`, `2h`, `1d` and so on. |
| `--host-header rewrite` | Send the target's host as `Host` instead of the public one (`http` only). |
| `--no-inspect` | Turn off the inspector. |
| `--no-copy` | Do not copy the address to the clipboard. |

**Inspector.** While a tunnel runs, <http://127.0.0.1:4040> lists the last
100 requests with their headers and bodies. Replay one against your app or
copy it as a cURL command. When 4040 is taken, porthop uses the next free
port.

**Good to know**

- Each key has a stable subdomain, so its address survives restarts.
- The client reconnects on its own, also after sleep or a network change. It
  stops with a clear message when the server rejects its key.
- `https://` targets are reached without checking their certificate, since
  local services usually have self-signed ones.
- `porthop serve` never serves hidden files such as `.env` or `.git`, and
  nothing outside the folder.

## Running the server

**Keys**

```sh
sudo porthop keys create --name laptop   # prints the new key once
sudo porthop keys list
sudo porthop keys revoke <id>
```

A new key works at once, and revoking one closes its tunnels. A key can use
only its own subdomain unless it was created with `--any-subdomain`; the
installer's first key can use any.

**Owner panel.** `https://tunnel.example.com/_admin` manages keys in a
browser and shows which tunnels are online. The password is in
`/etc/porthop/admin.env`.

**Upgrades and logs.** Run the install command again to upgrade; a release
that fails its health check is rolled back. Logs: `journalctl -u porthop`.
`--uninstall` removes porthop and keeps the keys, the admin password and the
certificate.

| Installer option | Environment variable | Default |
| --- | --- | --- |
| `--domain <host>` | `PORTHOP_DOMAIN` | asked |
| `--email <address>` | `PORTHOP_EMAIL` | none |
| `--ip <ipv4>` | `PORTHOP_PUBLIC_IP` | detected |
| `--port <port>` | `PORTHOP_PORT` | `8080` |
| `--package <spec>` | `PORTHOP_PACKAGE` | `porthop@latest` |
| | `PORTHOP_CLOUDFLARE_API_TOKEN` | asked |

The installer refuses to replace an existing porthop service, an Nginx site
for the same domain or a busy port. CI runs it on Ubuntu 22.04, 24.04 and
26.04 (x64) and 24.04 (arm64). Debian is supported but not covered by CI.

**Without Cloudflare.** Point `tunnel.example.com` and `*.tunnel.example.com`
at the server, put a wildcard certificate for both names in
`/etc/letsencrypt/live/tunnel.example.com/`, then run the installer. It skips
the DNS and certificate steps.

**Firewalls.** The installer opens ports 80 and 443 in ufw when ufw is active.
Cloud provider firewalls are yours to open.

**Without the installer.** Run `porthop server --domain tunnel.example.com
--tokens tokens.json --host 127.0.0.1 --port 8080` behind a TLS proxy that has
a wildcard certificate, such as Nginx or the included `Caddyfile`.
`porthop.service` is an example systemd unit and `tokens.example.json` shows
the keys file format. See `porthop --help` for all flags.

## Troubleshooting

| Message | Meaning |
| --- | --- |
| The app is not responding (502) | The tunnel is up, but nothing answered on the local port. |
| No tunnel here (404) | No client is connected for that address right now. |
| `rejected this auth key (HTTP 401)` | The key is wrong or was revoked. Run `porthop authtoken` with a valid key. |
| `answered HTTP 404 ... base domain` | `--server` points at something other than the server's domain. |
| `already served by another running client` | Another `porthop` with the same key holds that subdomain. |
| `server unavailable (HTTP 502)` | The server is restarting or down. The client keeps trying. |

## How it works

The server listens on one port behind the TLS proxy. Requests for the bare
domain go to the control plane (the home page, `/_admin`, and the WebSocket
endpoints clients connect to); requests for any subdomain go to that
subdomain's tunnel.

A client keeps one control connection and a pool of idle WebSocket
connections to the server. Each visitor connection takes one of them and
carries exactly one request to the local app, so a proxy that reuses
connections can never mix two visitors in one tunnel. WebSocket upgrades
become a raw byte stream once the app accepts them. The server pings every
20 seconds and replaces connections that stop answering; the client
reconnects when the server goes quiet.

## Development

```sh
npm ci
npm test
```

To try a change by hand without TLS:

```sh
node bin/porthop.js server --domain localhost:8080 --scheme http --token devtoken
node bin/porthop.js authtoken devtoken --server localhost:8080
node bin/porthop.js 3000 --insecure
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [CHANGELOG.md](CHANGELOG.md).
Report security problems privately as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
