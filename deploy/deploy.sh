#!/usr/bin/env bash
set -Eeuo pipefail
umask 022

APP_ROOT=/opt/services/apps/tunl
REPO="$APP_ROOT/repo"
RELEASES="$APP_ROOT/releases"
ENV_DIR=/var/lib/tunl
TOKENS="$ENV_DIR/tokens.json"
REPO_URL=git@github.com:nopeion/porthop.git
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
export GIT_SSH_COMMAND='ssh -i /root/.ssh/tunl-deploy -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes'

exec 9>/run/lock/tunl-deploy.lock
flock -n 9 || exit 0

if ! id tunl >/dev/null 2>&1; then
  useradd -r -s /usr/sbin/nologin -d "$ENV_DIR" -M tunl
fi
install -d -m 750 -o tunl -g tunl "$ENV_DIR"
if [[ ! -f "$TOKENS" ]]; then
  token=$(openssl rand -hex 32)
  printf '{\n  "%s": { "name": "nopeion" }\n}\n' "$token" > "$TOKENS"
  chown tunl:tunl "$TOKENS"
  chmod 600 "$TOKENS"
  printf '%s Created %s\n' "$(date -Is)" "$TOKENS"
fi

ADMIN_DIR=/etc/tunl
ADMIN_ENV="$ADMIN_DIR/admin.env"
admin_env_created=0
if [[ -L "$ADMIN_DIR" || ( -e "$ADMIN_DIR" && ! -d "$ADMIN_DIR" ) ]]; then
  printf '%s Invalid admin configuration path: %s\n' "$(date -Is)" "$ADMIN_DIR" >&2
  exit 1
fi
if [[ ! -e "$ADMIN_DIR" ]]; then
  install -d -m 750 -o root -g tunl "$ADMIN_DIR"
fi
if [[ -L "$ADMIN_ENV" || ( -e "$ADMIN_ENV" && ! -f "$ADMIN_ENV" ) ]]; then
  printf '%s Invalid admin password file: %s\n' "$(date -Is)" "$ADMIN_ENV" >&2
  exit 1
fi
if [[ ! -f "$ADMIN_ENV" ]]; then
  admin_env_tmp=$(mktemp "$ADMIN_DIR/.admin.env.XXXXXXXX")
  printf 'PORTHOP_ADMIN_PASSWORD=%s\n' "$(openssl rand -hex 32)" > "$admin_env_tmp"
  chown root:tunl "$admin_env_tmp"
  chmod 640 "$admin_env_tmp"
  mv -f "$admin_env_tmp" "$ADMIN_ENV"
  admin_env_created=1
  printf '%s Admin password initialized in %s\n' "$(date -Is)" "$ADMIN_ENV"
fi
chown root:tunl "$ADMIN_ENV"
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
  [[ -f "$src/tunl.service" ]] || return 0
  local changed=0
  cmp -s "$src/tunl.service" /etc/systemd/system/tunl.service || changed=1
  cmp -s "$src/deploy-tunl.service" /etc/systemd/system/deploy-tunl.service || changed=1
  cmp -s "$src/deploy-tunl.timer" /etc/systemd/system/deploy-tunl.timer || changed=1
  if [[ "$changed" -eq 0 ]]; then
    return 0
  fi
  install -m 644 "$src/tunl.service" /etc/systemd/system/tunl.service
  install -m 644 "$src/deploy-tunl.service" /etc/systemd/system/deploy-tunl.service
  install -m 644 "$src/deploy-tunl.timer" /etc/systemd/system/deploy-tunl.timer
  systemctl daemon-reload
  systemctl enable deploy-tunl.timer >/dev/null
}

install_edge() {
  local src="$1"
  local cert=/etc/letsencrypt/live/porthop.nopeion.dev/fullchain.pem
  local key=/etc/letsencrypt/live/porthop.nopeion.dev/privkey.pem
  local avail=/etc/nginx/sites-available/porthop.nopeion.dev
  local enabled=/etc/nginx/sites-enabled/porthop.nopeion.dev
  # The site this one replaced. Its tunl.nopeion.dev names now redirect from
  # the porthop site, so both must never be enabled together.
  local old_avail=/etc/nginx/sites-available/tunl.nopeion.dev
  local old_enabled=/etc/nginx/sites-enabled/tunl.nopeion.dev
  [[ -f "$src/porthop.nopeion.dev.conf" ]] || return 0
  if [[ ! -f "$cert" || ! -f "$key" ]]; then
    printf '%s TLS certificate missing, nginx site left unchanged\n' "$(date -Is)"
    return 0
  fi
  if [[ -f "$enabled" && ! -e "$old_enabled" ]] && cmp -s "$src/porthop.nopeion.dev.conf" "$avail"; then
    return 0
  fi
  local backup='' old_backup=''
  if [[ -f "$avail" ]]; then
    backup=$(mktemp)
    cp -a "$avail" "$backup"
  fi
  if [[ -f "$old_avail" ]]; then
    old_backup=$(mktemp)
    cp -a "$old_avail" "$old_backup"
  fi
  install -m 644 "$src/porthop.nopeion.dev.conf" "$avail"
  ln -sfn "$avail" "$enabled"
  rm -f "$old_enabled" "$old_avail"
  if nginx -t; then
    systemctl reload nginx
    [[ -n "$backup" ]] && rm -f "$backup"
    [[ -n "$old_backup" ]] && rm -f "$old_backup"
    if [[ -f "$src/certbot-renew.sh" ]]; then
      install -m 755 "$src/certbot-renew.sh" /etc/letsencrypt/renewal-hooks/deploy/tunl-reload-nginx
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
  if [[ -n "$old_backup" ]]; then
    mv "$old_backup" "$old_avail"
    ln -sfn "$old_avail" "$old_enabled"
  fi
  nginx -t
  return 1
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
  local ini=/var/lib/tunl/cloudflare.ini
  local cert=/etc/letsencrypt/live/porthop.nopeion.dev/fullchain.pem
  local stamp=/var/lib/tunl/.cert-attempt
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
  maybe_issue_cert "$src"
  install_edge "$src" || true
  if [[ -f "$TOKENS" ]] && { [[ "$admin_env_created" -eq 1 ]] || ! systemctl is-active --quiet tunl.service; }; then
    systemctl enable tunl.service >/dev/null
    systemctl restart tunl.service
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
  chown -R tunl:tunl "$build_dir"
  mv "$build_dir" "$release"
  build_dir=''
fi

previous=$(readlink -f "$APP_ROOT/current" 2>/dev/null || true)
previous_rev=$(cat "$APP_ROOT/.deploy-sha" 2>/dev/null || true)
ln -sfn "$release" "$APP_ROOT/.current-next"
mv -Tf "$APP_ROOT/.current-next" "$APP_ROOT/current"
install_units "$release/deploy"
write_revision "$revision"

healthy=false
systemctl enable tunl.service >/dev/null
if systemctl restart tunl.service; then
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
  journalctl -u tunl -n 40 --no-pager >&2 || true
  if [[ -n "$previous" && "$previous" == "$RELEASES/"* && -d "$previous" ]]; then
    ln -sfn "$previous" "$APP_ROOT/.current-next"
    mv -Tf "$APP_ROOT/.current-next" "$APP_ROOT/current"
    if [[ -n "$previous_rev" ]]; then
      write_revision "$previous_rev"
    fi
    systemctl restart tunl.service || true
  else
    systemctl stop tunl.service || true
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
systemctl enable --now deploy-tunl.timer >/dev/null

mapfile -t old < <(find "$RELEASES" -mindepth 1 -maxdepth 1 -type d ! -name '.build-*' -printf '%T@ %p\n' | sort -nr | awk 'NR>5 {print $2}')
if ((${#old[@]})); then
  for dir in "${old[@]}"; do
    [[ "$dir" == "$release" || "$dir" == "$previous" ]] && continue
    rm -rf -- "$dir"
  done
fi

printf '%s Deploy healthy: %s\n' "$(date -Is)" "$revision"
