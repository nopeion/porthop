# Push-to-deploy (Altunhost)

These files run the author's instance at `porthop.nopeion.dev`. They are specific
to that server; for a new server use `install.sh` (see the main README).

The instance was set up before the project was renamed from tunl to porthop.
Its system names (`tunl` user, `tunl.service`, `deploy-tunl.timer`,
`/opt/services/apps/tunl`, `/var/lib/tunl`, `/etc/tunl`) are kept, so the
running server updates without a migration. The server still reads the old
`TUNL_ADMIN_PASSWORD` and `TUNL_REVISION` names for the same reason. The old
domain only redirects: `https://<name>.tunl.nopeion.dev/...` answers 301 to
`https://<name>.porthop.nopeion.dev/...` (browsers follow it; a porthop client
still configured for the old server needs
`porthop config set-server porthop.nopeion.dev`).

The shared VPS already terminates TLS in nginx (`:443` stream →
`127.0.0.1:10443`). Do not install Caddy or replace nginx there. Push to
`main` on `nopeion/porthop`; `deploy-tunl.timer` checks GitHub once a minute,
builds a release under `/opt/services/apps/tunl/releases/<commit>`, switches
`current`, and restarts only `tunl.service`. A failed health check restores
the previous release. The nginx site is added only when
`/etc/letsencrypt/live/porthop.nopeion.dev/` exists, and only after `nginx -t`.

```sh
systemctl status tunl deploy-tunl.timer
journalctl -u deploy-tunl -n 80 --no-pager
curl --fail -H 'Host: localhost' http://127.0.0.1:8080/_health
```

Tokens live in `/var/lib/tunl/tokens.json` (not in git);
`systemctl reload tunl` reloads that file. Wildcard DNS must be grey-cloud
(DNS only):

    porthop.nopeion.dev       A    <vps>
    *.porthop.nopeion.dev     A    <vps>

`issue-cert.sh` creates those records and the Let's Encrypt wildcard
when `/var/lib/tunl/cloudflare.ini` holds a DNS-edit token. The minute timer
runs that script once when the file appears, then installs the nginx site
only after `nginx -t`.

`deploy.sh` initializes a separate owner password for the key panel at
`https://porthop.nopeion.dev/_admin`. It is stored outside the app checkout in
`/etc/tunl/admin.env`; retrieve it on the VPS with `sudo cat /etc/tunl/admin.env`
and keep it private.

## Files

    deploy.sh                 run by the timer: fetch, build, switch, health check, roll back
    deploy-tunl.service       oneshot unit that runs deploy.sh
    deploy-tunl.timer         runs deploy-tunl.service every minute
    tunl.service              the porthop server unit for this instance
    porthop.nopeion.dev.conf  nginx site (and the redirect from tunl.nopeion.dev)
    issue-cert.sh             DNS records and wildcard certificate
    certbot-renew.sh          reloads nginx after renewal
    install.sh                fresh VPS installer (not part of this setup)
