#!/usr/bin/env bash
set -Eeuo pipefail
umask 022

APP_ROOT=/opt/services/apps/porthop
REPO="$APP_ROOT/repo"
RELEASES="$APP_ROOT/releases"
ENV_DIR=/var/lib/porthop
TOKENS="$ENV_DIR/tokens.json"
REPO_URL=git@github.com:nopeion/porthop.git
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
export GIT_SSH_COMMAND='ssh -i /root/.ssh/porthop-deploy -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes'

exec 9>/run/lock/porthop-deploy.lock
flock -n 9 || exit 0

if ! id porthop >/dev/null 2>&1; then
  useradd -r -s /usr/sbin/nologin -d "$ENV_DIR" -M porthop
fi
install -d -m 750 -o porthop -g porthop "$ENV_DIR"
if [[ ! -f "$TOKENS" ]]; then
  printf '{"schema_version":1,"tokens":{}}\n' > "$TOKENS"
  chown porthop:porthop "$TOKENS"
  chmod 600 "$TOKENS"
  printf '%s Created %s; add a key with: sudo porthop keys create --name <name>\n' "$(date -Is)" "$TOKENS"
fi

ADMIN_DIR=/etc/porthop
ADMIN_ENV="$ADMIN_DIR/admin.env"
admin_env_created=0
if [[ -L "$ADMIN_DIR" || ( -e "$ADMIN_DIR" && ! -d "$ADMIN_DIR" ) ]]; then
  printf '%s Invalid admin configuration path: %s\n' "$(date -Is)" "$ADMIN_DIR" >&2
  exit 1
fi
if [[ ! -e "$ADMIN_DIR" ]]; then
  install -d -m 750 -o root -g porthop "$ADMIN_DIR"
fi
if [[ -L "$ADMIN_ENV" || ( -e "$ADMIN_ENV" && ! -f "$ADMIN_ENV" ) ]]; then
  printf '%s Invalid admin password file: %s\n' "$(date -Is)" "$ADMIN_ENV" >&2
  exit 1
fi
if [[ ! -f "$ADMIN_ENV" ]]; then
  admin_env_tmp=$(mktemp "$ADMIN_DIR/.admin.env.XXXXXXXX")
  printf 'PORTHOP_ADMIN_PASSWORD=%s\n' "$(openssl rand -hex 32)" > "$admin_env_tmp"
  chown root:porthop "$admin_env_tmp"
  chmod 640 "$admin_env_tmp"
  mv -f "$admin_env_tmp" "$ADMIN_ENV"
  admin_env_created=1
  printf '%s Admin password initialized in %s\n' "$(date -Is)" "$ADMIN_ENV"
fi
chown root:porthop "$ADMIN_ENV"
chmod 640 "$ADMIN_ENV"

if [[ ! -d "$REPO/.git" ]]; then
  install -d -m 755 "$APP_ROOT"
  git clone --branch main --quiet "$REPO_URL" "$REPO"
fi

cd "$REPO"
git fetch --quiet origin main
revision=$(git rev-parse FETCH_HEAD)
deployed=$(cat "$APP_ROOT/.deploy-sha" 2>/dev/null || true)

install_units() {
  local src="$1"
  [[ -f "$src/porthop.service" ]] || return 0
  local changed=0
  cmp -s "$src/porthop.service" /etc/systemd/system/porthop.service || changed=1
  cmp -s "$src/deploy-porthop.service" /etc/systemd/system/deploy-porthop.service || changed=1
  cmp -s "$src/deploy-porthop.timer" /etc/systemd/system/deploy-porthop.timer || changed=1
  if [[ "$changed" -eq 0 ]]; then
    return 0
  fi
  install -m 644 "$src/porthop.service" /etc/systemd/system/porthop.service
  install -m 644 "$src/deploy-porthop.service" /etc/systemd/system/deploy-porthop.service
  install -m 644 "$src/deploy-porthop.timer" /etc/systemd/system/deploy-porthop.timer
  systemctl daemon-reload
  systemctl enable deploy-porthop.timer >/dev/null
}

install_edge() {
  local src="$1"
  local cert=/etc/letsencrypt/live/porthop.nopeion.dev/fullchain.pem
  local key=/etc/letsencrypt/live/porthop.nopeion.dev/privkey.pem
  local avail=/etc/nginx/sites-available/porthop.nopeion.dev
  local enabled=/etc/nginx/sites-enabled/porthop.nopeion.dev
  [[ -f "$src/porthop.nopeion.dev.conf" ]] || return 0
  if [[ ! -f "$cert" || ! -f "$key" ]]; then
    printf '%s TLS certificate missing, nginx site left unchanged\n' "$(date -Is)"
    return 0
  fi
  if [[ -f "$enabled" ]] && cmp -s "$src/porthop.nopeion.dev.conf" "$avail"; then
    return 0
  fi
  local backup=''
  if [[ -f "$avail" ]]; then
    backup=$(mktemp)
    cp -a "$avail" "$backup"
  fi
  install -m 644 "$src/porthop.nopeion.dev.conf" "$avail"
  ln -sfn "$avail" "$enabled"
  if nginx -t; then
    systemctl reload nginx
    [[ -n "$backup" ]] && rm -f "$backup"
    if [[ -f "$src/certbot-renew.sh" ]]; then
      install -m 755 "$src/certbot-renew.sh" /etc/letsencrypt/renewal-hooks/deploy/porthop-reload-nginx
    fi
    return 0
  fi
  printf '%s nginx rejected the porthop site; restoring the previous config\n' "$(date -Is)" >&2
  rm -f "$enabled"
  if [[ -n "$backup" ]]; then
    mv "$backup" "$avail"
    ln -sfn "$avail" "$enabled"
  else
    rm -f "$avail"
  fi
  nginx -t
  return 1
}

# `sudo porthop keys ...` on this server, pointed at its keys file.
install_wrapper() {
  local wrapper=/usr/local/bin/porthop
  local content
  content=$(printf '#!/bin/sh\n# Written by %s/deploy.sh\nexport PORTHOP_TOKENS=%s\nexport PORTHOP_DOMAIN=porthop.nopeion.dev\nexec /usr/bin/node %s/current/bin/porthop.js "$@"\n' "$APP_ROOT" "$TOKENS" "$APP_ROOT")
  if [[ -f "$wrapper" ]] && [[ "$(cat "$wrapper")" == "$content" ]]; then
    return 0
  fi
  printf '%s\n' "$content" > "$wrapper.next"
  chmod 755 "$wrapper.next"
  mv -f "$wrapper.next" "$wrapper"
}

write_revision() {
  printf 'PORTHOP_REVISION=%s\n' "$1" > "$APP_ROOT/.revision.env.next"
  mv -f "$APP_ROOT/.revision.env.next" "$APP_ROOT/revision.env"
}

edge_src() {
  if [[ -d "$APP_ROOT/current/deploy" ]]; then
    printf '%s\n' "$APP_ROOT/current/deploy"
  else
    printf '%s\n' "$REPO/deploy"
  fi
}

# One attempt per cloudflare.ini generation. A failure does not retry until the
# file is replaced, so a bad token cannot loop apt/certbot every minute.
maybe_issue_cert() {
  local src="$1"
  local ini=/var/lib/porthop/cloudflare.ini
  local cert=/etc/letsencrypt/live/porthop.nopeion.dev/fullchain.pem
  local stamp=/var/lib/porthop/.cert-attempt
  [[ -f "$ini" && ! -f "$cert" && -f "$src/issue-cert.sh" ]] || return 0
  if [[ -f "$stamp" && "$stamp" -nt "$ini" ]]; then
    return 0
  fi
  touch "$stamp"
  if bash "$src/issue-cert.sh"; then
    rm -f "$stamp"
  else
    printf '%s Certificate issue failed; replace %s to retry\n' "$(date -Is)" "$ini" >&2
  fi
}

if [[ "$revision" == "$deployed" ]]; then
  src=$(edge_src)
  install_units "$src"
  install_wrapper
  maybe_issue_cert "$src"
  install_edge "$src" || true
  if [[ -f "$TOKENS" ]] && { [[ "$admin_env_created" -eq 1 ]] || ! systemctl is-active --quiet porthop.service; }; then
    systemctl enable porthop.service >/dev/null
    systemctl restart porthop.service
  fi
  exit 0
fi

printf '%s Deploy %s -> %s\n' "$(date -Is)" "${deployed:-none}" "$revision"
mkdir -p "$RELEASES"
release="$RELEASES/$revision"
build_dir=''
trap 'if [[ -n "$build_dir" && "$build_dir" == "$RELEASES"/.build-* ]]; then rm -rf -- "$build_dir"; fi' EXIT

if [[ ! -f "$release/.build-complete" ]]; then
  build_dir=$(mktemp -d "$RELEASES/.build-XXXXXXXX")
  git archive "$revision" | tar -x -C "$build_dir"
  bash -n "$build_dir/deploy/deploy.sh"
  (cd "$build_dir" && /usr/bin/npm ci --omit=dev --ignore-scripts --no-audit --no-fund)
  printf '%s\n' "$revision" > "$build_dir/.revision"
  touch "$build_dir/.build-complete"
  chown -R porthop:porthop "$build_dir"
  mv "$build_dir" "$release"
  build_dir=''
fi

previous=$(readlink -f "$APP_ROOT/current" 2>/dev/null || true)
previous_rev=$(cat "$APP_ROOT/.deploy-sha" 2>/dev/null || true)
ln -sfn "$release" "$APP_ROOT/.current-next"
mv -Tf "$APP_ROOT/.current-next" "$APP_ROOT/current"
install_units "$release/deploy"
install_wrapper
write_revision "$revision"

healthy=false
systemctl enable porthop.service >/dev/null
if systemctl restart porthop.service; then
  for _ in $(seq 1 30); do
    if curl --fail --silent --max-time 2 -H 'Host: localhost' http://127.0.0.1:8080/_health | grep -Fq "$revision"; then
      healthy=true
      break
    fi
    sleep 1
  done
fi

if [[ "$healthy" != true ]]; then
  printf '%s Health check failed for %s\n' "$(date -Is)" "$revision" >&2
  journalctl -u porthop -n 40 --no-pager >&2 || true
  if [[ -n "$previous" && "$previous" == "$RELEASES/"* && -d "$previous" ]]; then
    ln -sfn "$previous" "$APP_ROOT/.current-next"
    mv -Tf "$APP_ROOT/.current-next" "$APP_ROOT/current"
    if [[ -n "$previous_rev" ]]; then
      write_revision "$previous_rev"
    fi
    systemctl restart porthop.service || true
  else
    systemctl stop porthop.service || true
  fi
  exit 1
fi

maybe_issue_cert "$release/deploy"
install_edge "$release/deploy" || printf '%s Edge install skipped or rejected; app release is still active\n' "$(date -Is)" >&2
bash -n "$release/deploy/deploy.sh"
install -m 755 "$release/deploy/deploy.sh" "$APP_ROOT/.deploy-next"
mv -f "$APP_ROOT/.deploy-next" "$APP_ROOT/deploy.sh"
printf '%s\n' "$revision" > "$APP_ROOT/.deploy-sha-next"
mv -f "$APP_ROOT/.deploy-sha-next" "$APP_ROOT/.deploy-sha"
systemctl enable --now deploy-porthop.timer >/dev/null

mapfile -t old < <(find "$RELEASES" -mindepth 1 -maxdepth 1 -type d ! -name '.build-*' -printf '%T@ %p\n' | sort -nr | awk 'NR>5 {print $2}')
if ((${#old[@]})); then
  for dir in "${old[@]}"; do
    [[ "$dir" == "$release" || "$dir" == "$previous" ]] && continue
    rm -rf -- "$dir"
  done
fi

printf '%s Deploy healthy: %s\n' "$(date -Is)" "$revision"
