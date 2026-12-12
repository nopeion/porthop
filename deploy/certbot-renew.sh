#!/usr/bin/env bash
set -euo pipefail
if [[ "${RENEWED_LINEAGE:-}" != /etc/letsencrypt/live/tunl.nopeion.dev ]]; then
  exit 0
fi
if nginx -t; then
  systemctl reload nginx
else
  printf '%s tunl cert renewed but nginx -t failed; not reloading\n' "$(date -Is)" >&2
fi
