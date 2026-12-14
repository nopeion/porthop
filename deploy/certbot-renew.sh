#!/usr/bin/env bash
set -euo pipefail
# porthop.nopeion.dev serves the tunnels; tunl.nopeion.dev only redirects to it.
case "${RENEWED_LINEAGE:-}" in
  /etc/letsencrypt/live/porthop.nopeion.dev | /etc/letsencrypt/live/tunl.nopeion.dev) ;;
  *) exit 0 ;;
esac
if nginx -t; then
  systemctl reload nginx
else
  printf '%s porthop cert renewed but nginx -t failed; not reloading\n' "$(date -Is)" >&2
fi
