# The author's instance

The files in this folder, except `install.sh`, run porthop.nopeion.dev, the
author's own server. They fit that one machine. To set up your own server,
use `install.sh` as described in the [main README](../README.md).

## How it deploys

`deploy-porthop.timer` runs `deploy.sh` every minute. When `main` has a new
commit, the script builds a release in
`/opt/services/apps/porthop/releases/<commit>`, points `current` at it and
restarts `porthop.service`. If the new release fails its health check, the
previous one comes back.

The same script keeps the systemd units, the Nginx site and the `porthop`
command in `/usr/local/bin` up to date. The Nginx site changes only after
`nginx -t` accepts it.

Nginx terminates TLS. Port 443 is a stream proxy that routes by name to
`127.0.0.1:10443`, where the site from `porthop.nopeion.dev.conf` listens.
`tunl.nopeion.dev`, the instance's earlier name, redirects every address to
the same name under `porthop.nopeion.dev`.

## Commands

```sh
systemctl status porthop deploy-porthop.timer
journalctl -u porthop -n 50 --no-pager
journalctl -u deploy-porthop -n 50 --no-pager
sudo porthop keys list
sudo cat /etc/porthop/admin.env
curl -fsS -H 'Host: localhost' http://127.0.0.1:8080/_health
```

## Files

| File | Purpose |
| --- | --- |
| `deploy.sh` | Fetches, builds, switches releases, checks health, rolls back. |
| `deploy-porthop.service` | Runs `deploy.sh` once. |
| `deploy-porthop.timer` | Starts `deploy-porthop.service` every minute. |
| `porthop.service` | The tunnel server. |
| `porthop.nopeion.dev.conf` | The Nginx site and the redirect from the old domain. |
| `issue-cert.sh` | Creates the DNS records and the wildcard certificate, once. |
| `certbot-renew.sh` | Reloads Nginx after a certificate renewal. |
| `install.sh` | The public one-command installer. This instance does not use it. |

Secrets stay on the server and out of git: keys in
`/var/lib/porthop/tokens.json`, the panel password in `/etc/porthop/admin.env`,
and the Cloudflare token used for renewals in
`/var/lib/porthop/cloudflare.ini`.
