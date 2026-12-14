# Changelog

Notable changes to porthop. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow
[Semantic Versioning](https://semver.org/).

## [1.2.0] - 2026-12-14

### Added

- `porthop 3000` as a short form of `porthop http 3000`.
- `porthop serve [folder]` shares a folder. Hidden files such as `.env` and
  `.git` are never served, and nothing outside the folder is reachable.
- `--allow-ip` accepts visitors only from the given addresses or ranges.
- `--ttl` closes a tunnel after a set time, such as `2h`.
- The public address is copied to the clipboard and is clickable in
  terminals that support links. `--no-copy` turns copying off.
- The inspector copies any request as a cURL command.

### Changed

- New pages in one light and dark style: a home page on the server's domain
  instead of version text, clearer error pages that name the address, a
  redesigned owner panel and inspector, and folder listings for
  `porthop serve`.
- Behind a local proxy, the visitor's address now comes from the last
  `X-Forwarded-For` entry, then `X-Real-IP`. This drives `--allow-ip` and
  the owner panel's sign-in limits.
- The server no longer reads the pre-rename `TUNL_ADMIN_PASSWORD` and
  `TUNL_REVISION` variables. Use `PORTHOP_ADMIN_PASSWORD` and
  `PORTHOP_REVISION`.

## [1.1.1] - 2026-12-14

The first npm release of the changes below. Version 1.1.0 was tagged but
never became installable: npm held its publish for a maintainer's approval
(staged publishing), and it was not approved in time. Releases are now
staged on purpose and approved by hand.


### Security

- The server forwards exactly one request per public connection and asks the
  local service to close after its response. Behind a front proxy that reuses
  upstream connections (Caddy, or nginx with `keepalive`), the next visitor's
  request, for any subdomain, could otherwise reach the tunnel that served
  the previous one.
- Request heads that two parsers could read differently are refused with 400:
  two `Host` headers, `Content-Length` next to `Transfer-Encoding`, stray line
  endings, folded header lines.
- The client's inspector answers only under `127.0.0.1` and `localhost`, so a
  web page cannot read captured requests through DNS rebinding.
- Owner panel sign-in limits now count each client address that the local
  proxy reports. Before, everyone behind nginx shared one counter, so ten
  wrong guesses locked the owner out as well.

### Fixed

- Body bytes that arrived while a visitor waited for a free tunnel socket were
  lost.
- Idle tunnel sockets that stopped answering pings stayed in the pool, and a
  visitor handed one hung. They are now dropped and replaced.
- After a sleep or a network change the client showed "connected" on a dead
  connection. It now notices within 45 seconds and reconnects, and the server
  hands the subdomain to the new session at once instead of answering "already
  in use" for up to 40 seconds.
- A key made with `porthop keys create` works on its first use: the server
  rereads the keys file when it sees an unknown key.
- `porthop http <port>` reaches local services that listen only on IPv6
  (`::1`), such as the Vite dev server.
- The client stops with a clear message when the server rejects its key or a
  subdomain it can never get, instead of retrying forever.

### Added

- `porthop http host:port` and `porthop http https://host:port` forward to
  other machines and to local HTTPS services.
- `--basic-auth user:password` (or `PORTHOP_BASIC_AUTH`) asks visitors for a
  password. The server checks it and removes the header before forwarding.
- The inspector shows request and response headers and bodies (un-chunked and
  decompressed), replays a request, and moves to port 4041 and up when 4040
  is taken.
- The owner panel lists each key's live tunnels and can create keys that may
  use other subdomains too.
- The installer supports Ubuntu 26.04 and Debian 12 or newer, installs
  Node.js 26 LTS, and no longer needs `--email`.
- Tags are published to npm with provenance by a release workflow.

## [1.0.0] - 2026-12-13

First release.

[1.2.0]: https://github.com/nopeion/porthop/releases/tag/v1.2.0
[1.1.1]: https://github.com/nopeion/porthop/releases/tag/v1.1.1
[1.0.0]: https://www.npmjs.com/package/porthop/v/1.0.0
