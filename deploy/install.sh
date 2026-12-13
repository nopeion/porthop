#!/usr/bin/env bash
# porthop installer for an Ubuntu (22.04 or newer) or Debian (12 or newer) server.
#
#   curl -fsSL https://raw.githubusercontent.com/nopeion/porthop/main/deploy/install.sh \
#     | sudo bash -s -- --domain tunnel.example.com
#
# It installs Node.js and porthop under /opt/porthop, points <domain> and
# *.<domain> at this server through Cloudflare DNS, gets a wildcard
# certificate, configures Nginx and systemd, and prints your first auth key.
# Run it again to upgrade. --uninstall removes it and keeps keys and the
# certificate.
set -Eeuo pipefail
umask 022
# Name the command whenever set -e stops the script, so no failure is silent.
trap 'printf "porthop installer: line %s failed: %s\n" "$LINENO" "$BASH_COMMAND" >&2' ERR

PROG='porthop installer'
APP_ROOT=/opt/porthop
DATA_DIR=/var/lib/porthop
ETC_DIR=/etc/porthop
STATE_FILE=$ETC_DIR/install.env
SERVICE_FILE=/etc/systemd/system/porthop.service
WRAPPER=/usr/local/bin/porthop
CF_INI=/etc/letsencrypt/porthop-cloudflare.ini
MARKER='# managed by porthop installer'
NODE_MAJOR=26
NODE=$APP_ROOT/node/bin/node

DOMAIN=${PORTHOP_DOMAIN:-}
EMAIL=${PORTHOP_EMAIL:-}
PORT=${PORTHOP_PORT:-}
PUBLIC_IP=${PORTHOP_PUBLIC_IP:-}
PACKAGE=${PORTHOP_PACKAGE:-porthop@latest}
CF_TOKEN=${PORTHOP_CLOUDFLARE_API_TOKEN:-}
ACTION=install

STARTED=0
COMPLETED=0
BUILD_DIR=''
RELEASE=''
REVISION=''
PREV_RELEASE=''
PREV_NODE=''
PREV_REVISION_ENV=''

usage() {
  cat <<'USAGE'
Usage: install.sh [--domain <host>] [options]

  --domain <host>     base domain; tunnels get <name>.<host>
  --email <address>   Let's Encrypt account email (optional)
  --ip <ipv4>         public IPv4 for the DNS records (detected if omitted)
  --port <port>       local port for the porthop server (default 8080)
  --package <spec>    npm package to install (default porthop@latest)
  --uninstall         remove porthop; keys, admin password and certificate stay
  -h, --help          show this help

Missing values are asked for on the terminal. The Cloudflare API token comes
from PORTHOP_CLOUDFLARE_API_TOKEN or is asked for without echo; it needs
Zone:Read and DNS:Edit on the domain's zone. It is only needed when there is
no certificate in /etc/letsencrypt/live/<domain>/ yet.

Running the installer again upgrades an existing installation.
USAGE
}

fail() { printf '%s: %s\n' "$PROG" "$1" >&2; exit 1; }
say() { printf '==> %s\n' "$1"; }
have_tty() { { : </dev/tty; } 2>/dev/null; }

# ask VAR "question" [secret]: reads from the terminal even under curl | bash.
ask() {
  local answer=''
  have_tty || return 0
  if [[ -n ${3:-} ]]; then
    read -r -s -p "$2" answer </dev/tty || true
    printf '\n' >&2
  else
    read -r -p "$2" answer </dev/tty || true
  fi
  printf -v "$1" '%s' "$answer"
}

need_value() {
  [[ $# -ge 2 && -n $2 ]] || fail "$1 needs a value"
}

apt_install() {
  local missing=() package
  for package in "$@"; do
    dpkg-query -W -f='${Status}' "$package" 2>/dev/null | grep -q 'install ok installed' || missing+=("$package")
  done
  ((${#missing[@]})) || return 0
  say "installing ${missing[*]}"
  DEBIAN_FRONTEND=noninteractive apt-get update -qq </dev/null
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${missing[@]}" </dev/null >/dev/null
}

# Atomic symlink switch.
point() {
  ln -sfn "$1" "$2.next"
  mv -Tf "$2.next" "$2"
}

remove_if_managed() {
  local file
  for file in "$@"; do
    if [[ -f $file && ! -L $file ]] && grep -qF "$MARKER" "$file"; then rm -f "$file"; fi
  done
}

parse_args() {
  while (($#)); do
    case $1 in
      --domain) need_value "$@"; DOMAIN=$2; shift 2 ;;
      --email) need_value "$@"; EMAIL=$2; shift 2 ;;
      --ip) need_value "$@"; PUBLIC_IP=$2; shift 2 ;;
      --port) need_value "$@"; PORT=$2; shift 2 ;;
      --package) need_value "$@"; PACKAGE=$2; shift 2 ;;
      --uninstall) ACTION=uninstall; shift ;;
      -h | --help) usage; exit 0 ;;
      *) fail "unknown option: $1 (see --help)" ;;
    esac
  done
}

check_system() {
  [[ ${EUID:-$(id -u)} -eq 0 ]] || fail 'run it as root, for example: curl -fsSL <url> | sudo bash -s -- --domain <host>'
  [[ -r /etc/os-release ]] || fail 'cannot identify the operating system'
  # shellcheck source=/dev/null
  . /etc/os-release
  local oldest
  case "${ID:-}" in
    ubuntu) oldest=22.04 ;;
    debian) oldest=12 ;;
    *) fail "this installer supports Ubuntu 22.04+ and Debian 12+ (found ${PRETTY_NAME:-an unknown system})" ;;
  esac
  if [[ -z ${VERSION_ID:-} ]] || ! printf '%s\n%s\n' "$oldest" "$VERSION_ID" | sort -V -C; then
    fail "this installer needs ${ID^} $oldest or newer (found ${PRETTY_NAME:-an unknown version})"
  fi
  case $(uname -m) in
    x86_64) NODE_ARCH=x64 ;;
    aarch64) NODE_ARCH=arm64 ;;
    *) fail "unsupported CPU architecture: $(uname -m)" ;;
  esac
  command -v systemctl >/dev/null || fail 'systemd is required'
  exec 9>/run/lock/porthop-install.lock
  flock -n 9 || fail 'another porthop installer is already running'
}

load_state() {
  if [[ -f $STATE_FILE ]]; then
    local installed_domain installed_port
    installed_domain=$(sed -n 's/^DOMAIN=//p' "$STATE_FILE")
    installed_port=$(sed -n 's/^PORT=//p' "$STATE_FILE")
    [[ -n $installed_domain ]] || fail "$STATE_FILE is damaged; run with --uninstall and install again"
    if [[ -n $DOMAIN && ${DOMAIN,,} != "$installed_domain" ]]; then
      fail "porthop is installed for $installed_domain; run --uninstall first to change the domain"
    fi
    DOMAIN=$installed_domain
    PORT=${installed_port:-8080}
    [[ $ACTION == uninstall ]] || ACTION=upgrade
  elif [[ $ACTION == uninstall ]]; then
    fail 'porthop was not installed by this installer'
  fi
}

set_paths() {
  CERT=/etc/letsencrypt/live/$DOMAIN/fullchain.pem
  KEY=/etc/letsencrypt/live/$DOMAIN/privkey.pem
  AVAILABLE=/etc/nginx/sites-available/porthop-$DOMAIN.conf
  ENABLED=/etc/nginx/sites-enabled/porthop-$DOMAIN.conf
  RENEW_HOOK=/etc/letsencrypt/renewal-hooks/deploy/porthop-$DOMAIN
}

collect_inputs() {
  [[ -n $DOMAIN ]] || ask DOMAIN 'Base domain for tunnels (for example tunnel.example.com): '
  [[ -n $DOMAIN ]] || fail 'a domain is required: --domain tunnel.example.com'
  DOMAIN=${DOMAIN,,}
  [[ $DOMAIN =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$ ]] || fail "\"$DOMAIN\" is not a hostname (leave out the scheme and port)"
  PORT=${PORT:-8080}
  if ! [[ $PORT =~ ^[0-9]{1,5}$ ]] || ((PORT < 1 || PORT > 65535)); then fail '--port must be between 1 and 65535'; fi
  set_paths
  if [[ ! -f $CERT || ! -f $KEY ]]; then
    [[ -n $CF_TOKEN ]] || ask CF_TOKEN 'Cloudflare API token with Zone:Read and DNS:Edit (input hidden): ' secret
    [[ -n $CF_TOKEN ]] || fail "a Cloudflare API token is needed for the wildcard certificate (or put a certificate in /etc/letsencrypt/live/$DOMAIN/)"
    [[ $CF_TOKEN != *[[:space:]]* ]] || fail 'the Cloudflare API token must not contain whitespace'
    # Let's Encrypt stopped sending expiry mail in 2025, so the address is
    # optional; it only matters for the rare policy notice.
    if [[ -n $EMAIL && ! $EMAIL =~ ^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$ ]]; then
      fail "\"$EMAIL\" is not an email address"
    fi
  fi
}

preflight() {
  [[ ! -e $SERVICE_FILE ]] || fail "$SERVICE_FILE already exists; refusing to replace it"
  [[ ! -e $APP_ROOT ]] || fail "$APP_ROOT already exists and was not installed by this installer"
  [[ ! -e $AVAILABLE && ! -L $ENABLED ]] || fail "an Nginx site for $DOMAIN already exists"
  [[ ! -e $RENEW_HOOK ]] || fail "a Certbot renewal hook already exists at $RENEW_HOOK"
  if ss -H -ltn "( sport = :$PORT )" | grep -q .; then fail "port $PORT is in use; choose another with --port"; fi
  # Nginx must be able to own 80/443: either it already serves them, or they
  # are free for it.
  if ! command -v nginx >/dev/null || ! systemctl is-active --quiet nginx; then
    local busy
    busy=$(ss -H -ltnp '( sport = :80 or sport = :443 )' | { grep -oE 'users:\(\("[^"]+"' || true; } | cut -d'"' -f2 | sort -u | tr '\n' ' ')
    if [[ -n $busy ]]; then
      fail "ports 80/443 are used by: ${busy% }; stop that service or put Nginx in front of it"
    fi
  fi
  command -v nginx >/dev/null || return 0
  nginx -t >/dev/null 2>&1 || fail 'the existing Nginx configuration is invalid; fix it first'
  local dump
  dump=$(nginx -T 2>/dev/null)
  if printf '%s\n' "$dump" | awk '
    /^[[:space:]]*stream[[:space:]]*\{/ { in_stream = 1 }
    in_stream {
      if (/listen[[:space:]].*443/) found = 1
      line = $0
      opens = gsub(/\{/, "", line)
      closes = gsub(/\}/, "", line)
      depth += opens - closes
      if (depth == 0) in_stream = 0
    }
    END { exit !found }
  '; then
    fail 'Nginx has a stream listener on port 443; this installer needs Nginx to terminate TLS itself'
  fi
  if printf '%s\n' "$dump" | grep -Fq "$DOMAIN"; then
    fail "the Nginx configuration already mentions $DOMAIN; resolve that first"
  fi
}

install_node() {
  local base=https://nodejs.org/dist/latest-v$NODE_MAJOR.x sums file sha version dir tmp
  sums=$(curl -fsSL "$base/SHASUMS256.txt") || fail 'could not reach nodejs.org'
  file=$(printf '%s\n' "$sums" | { grep -oE "node-v[0-9]+\.[0-9]+\.[0-9]+-linux-$NODE_ARCH\.tar\.xz$" || true; } | head -1)
  [[ -n $file ]] || fail "no Node.js $NODE_MAJOR build found for linux-$NODE_ARCH"
  sha=$(printf '%s\n' "$sums" | awk -v f="$file" '$2 == f { print $1 }')
  version=${file#node-}
  version=${version%%-linux-*}
  dir=$APP_ROOT/runtime/node-$version-$NODE_ARCH
  if [[ ! -x $dir/bin/node ]]; then
    say "installing Node.js $version"
    tmp=$(mktemp -d)
    curl -fsSL "$base/$file" -o "$tmp/$file" || fail 'Node.js download failed'
    printf '%s  %s\n' "$sha" "$tmp/$file" | sha256sum -c --quiet - || fail 'the Node.js download did not match its checksum'
    install -d -m 755 "$dir"
    tar -xJf "$tmp/$file" -C "$dir" --strip-components=1 --no-same-owner
    rm -rf -- "$tmp"
  fi
  point "$dir" "$APP_ROOT/node"
}

install_release() {
  local release_id pkg_dir version
  release_id=$(date -u +%Y%m%dT%H%M%SZ)
  install -d -m 755 "$APP_ROOT/releases"
  BUILD_DIR=$(mktemp -d "$APP_ROOT/releases/.build-XXXXXXXX")
  say "installing $PACKAGE"
  (cd "$BUILD_DIR" && PATH="$APP_ROOT/node/bin:$PATH" npm install --prefix "$BUILD_DIR" \
    --omit=dev --ignore-scripts --no-audit --no-fund --no-update-notifier --loglevel=error "$PACKAGE" </dev/null >/dev/null) \
    || fail "npm could not install $PACKAGE"
  pkg_dir=$BUILD_DIR/node_modules/porthop
  [[ -f $pkg_dir/bin/porthop.js ]] || fail "$PACKAGE is not the porthop package"
  version=$("$NODE" -p 'require(process.argv[1]).version' "$pkg_dir/package.json")
  chown -R root:root "$BUILD_DIR"
  chmod -R a+rX "$BUILD_DIR"
  RELEASE=$APP_ROOT/releases/$release_id
  mv -T "$BUILD_DIR" "$RELEASE"
  BUILD_DIR=''
  PKG_VERSION=$version
  REVISION=$version-$release_id
}

setup_accounts() {
  getent group porthop >/dev/null || groupadd --system porthop
  id porthop >/dev/null 2>&1 || useradd --system --gid porthop --shell /usr/sbin/nologin --home-dir "$DATA_DIR" --no-create-home porthop
  if [[ -L $DATA_DIR || (-e $DATA_DIR && ! -d $DATA_DIR) ]]; then fail "invalid data directory: $DATA_DIR"; fi
  install -d -m 750 -o porthop -g porthop "$DATA_DIR"
  local tokens=$DATA_DIR/tokens.json
  if [[ -L $tokens || (-e $tokens && ! -f $tokens) ]]; then fail "invalid tokens file: $tokens"; fi
  [[ -f $tokens ]] || printf '{"schema_version":1,"tokens":{}}\n' >"$tokens"
  chown porthop:porthop "$tokens"
  chmod 600 "$tokens"
  if [[ -L $ETC_DIR || (-e $ETC_DIR && ! -d $ETC_DIR) ]]; then fail "invalid configuration directory: $ETC_DIR"; fi
  install -d -m 750 -o root -g porthop "$ETC_DIR"
  local admin=$ETC_DIR/admin.env
  if [[ ! -f $admin ]]; then
    (umask 077 && printf 'PORTHOP_ADMIN_PASSWORD=%s\n' "$(openssl rand -hex 32)" >"$admin")
  fi
  grep -q '^PORTHOP_ADMIN_PASSWORD=.' "$admin" || fail "$admin must define PORTHOP_ADMIN_PASSWORD"
  chown root:porthop "$admin"
  chmod 640 "$admin"
}

issue_certificate() {
  say "pointing $DOMAIN and *.$DOMAIN at this server (Cloudflare DNS)"
  CLOUDFLARE_API_TOKEN=$CF_TOKEN PORTHOP_DOMAIN=$DOMAIN PORTHOP_PUBLIC_IP=$PUBLIC_IP \
    "$NODE" "$RELEASE/node_modules/porthop/src/cloudflare-dns.js" </dev/null \
    || fail 'could not update the Cloudflare DNS records'
  apt_install certbot python3-certbot-dns-cloudflare
  install -d -m 755 /etc/letsencrypt
  (umask 077 && printf 'dns_cloudflare_api_token = %s\n' "$CF_TOKEN" >"$CF_INI")
  chmod 600 "$CF_INI"
  say "requesting a wildcard certificate for $DOMAIN from Let's Encrypt"
  local account=(--register-unsafely-without-email)
  [[ -z $EMAIL ]] || account=(--email "$EMAIL")
  certbot certonly --non-interactive --agree-tos "${account[@]}" \
    --dns-cloudflare --dns-cloudflare-credentials "$CF_INI" \
    --dns-cloudflare-propagation-seconds 30 \
    -d "$DOMAIN" -d "*.$DOMAIN" </dev/null >/dev/null \
    || fail 'certbot could not issue the certificate (see /var/log/letsencrypt/letsencrypt.log)'
  [[ -f $CERT && -f $KEY ]] || fail 'the wildcard certificate was not issued'
}

write_unit() {
  cat >"$SERVICE_FILE" <<UNIT
$MARKER
[Unit]
Description=porthop tunnel server
After=network-online.target
Wants=network-online.target

[Service]
User=porthop
Group=porthop
WorkingDirectory=$DATA_DIR
EnvironmentFile=-$APP_ROOT/.revision.env
EnvironmentFile=-$ETC_DIR/admin.env
ExecStart=$NODE $APP_ROOT/current/node_modules/porthop/bin/porthop.js server --domain $DOMAIN --host 127.0.0.1 --port $PORT --tokens $DATA_DIR/tokens.json --ask-port 0
ExecReload=/bin/kill -HUP \$MAINPID
Restart=always
RestartSec=3
TimeoutStopSec=15
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ReadWritePaths=$DATA_DIR
ProtectHome=true
UMask=0027

[Install]
WantedBy=multi-user.target
UNIT
  chmod 644 "$SERVICE_FILE"
}

# `porthop keys ...` on the server, already pointed at this installation.
write_wrapper() {
  if [[ -e $WRAPPER ]] && ! grep -qF "$MARKER" "$WRAPPER" 2>/dev/null; then
    printf '%s: %s exists and is not ours; skipped the porthop command wrapper\n' "$PROG" "$WRAPPER" >&2
    return 0
  fi
  cat >"$WRAPPER" <<WRAP
#!/bin/sh
$MARKER
export PORTHOP_TOKENS=$DATA_DIR/tokens.json
export PORTHOP_DOMAIN=$DOMAIN
exec $NODE $APP_ROOT/current/node_modules/porthop/bin/porthop.js "\$@"
WRAP
  chmod 755 "$WRAPPER"
}

write_revision() {
  printf 'PORTHOP_REVISION=%s\n' "$1" >"$APP_ROOT/.revision.env.next"
  mv -f "$APP_ROOT/.revision.env.next" "$APP_ROOT/.revision.env"
}

write_edge() {
  local map_name
  map_name="porthop_upgrade_$(printf '%s' "$DOMAIN" | sha256sum | cut -c1-8)"
  cat >"$AVAILABLE" <<NGINX
$MARKER
map \$http_upgrade \$$map_name {
    default upgrade;
    '' close;
}

server {
    listen 80;
    listen [::]:80;
    server_name $DOMAIN *.$DOMAIN;
    location / { return 301 https://\$host\$request_uri; }
}

server {
    listen 443 ssl;
    listen [::]:443 ssl;
    http2 on;
    server_name $DOMAIN *.$DOMAIN;
    ssl_certificate $CERT;
    ssl_certificate_key $KEY;

    location / {
        proxy_pass http://127.0.0.1:$PORT;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection \$$map_name;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Forwarded-Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$remote_addr;
        proxy_buffering off;
        proxy_request_buffering off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
        client_max_body_size 0;
    }
}
NGINX
  chmod 644 "$AVAILABLE"
  ln -sfn "$AVAILABLE" "$ENABLED"
  install -d -m 755 /etc/letsencrypt/renewal-hooks/deploy
  cat >"$RENEW_HOOK" <<HOOK
#!/usr/bin/env bash
$MARKER
set -Eeuo pipefail
if [[ "\${RENEWED_LINEAGE:-}" == "/etc/letsencrypt/live/$DOMAIN" ]]; then
  nginx -t
  systemctl reload nginx
fi
HOOK
  chmod 755 "$RENEW_HOOK"
}

# "http2 on" needs Nginx 1.25.1+; Ubuntu 22.04/24.04 ship 1.18/1.24.
fix_http2_for_old_nginx() {
  local v
  v=$(nginx -v 2>&1 | { grep -oE '[0-9]+\.[0-9]+\.[0-9]+' || true; } | head -1)
  if [[ -n $v ]] && printf '%s\n%s\n' "$v" 1.25.1 | sort -V -C; then
    sed -i -e '/^    http2 on;$/d' -e 's/listen 443 ssl;/listen 443 ssl http2;/' -e 's/listen \[::\]:443 ssl;/listen [::]:443 ssl http2;/' "$AVAILABLE"
  fi
}

open_firewall() {
  if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q '^Status: active'; then
    say 'allowing 80/tcp and 443/tcp in ufw'
    ufw allow 80/tcp >/dev/null
    ufw allow 443/tcp >/dev/null
  fi
}

start_and_check() {
  systemctl daemon-reload
  systemctl enable porthop >/dev/null 2>&1
  systemctl restart porthop
  local _
  for _ in $(seq 1 30); do
    if curl -fsS --max-time 2 -H "Host: $DOMAIN" "http://127.0.0.1:$PORT/_health" 2>/dev/null | grep -Fq "$REVISION"; then
      return 0
    fi
    sleep 1
  done
  journalctl -u porthop -n 30 --no-pager >&2 || true
  fail 'porthop did not pass its health check'
}

check_https() {
  local _
  for _ in $(seq 1 10); do
    if curl -fsS --max-time 5 --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN/_health" 2>/dev/null | grep -Fq "$REVISION"; then
      return 0
    fi
    sleep 1
  done
  fail "HTTPS through Nginx did not reach porthop (check /etc/nginx and $CERT)"
}

has_keys() {
  "$NODE" -e '
    const doc = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const map = doc.schema_version === 1 ? doc.tokens : doc;
    process.exit(Object.keys(map ?? {}).length > 0 ? 0 : 1);
  ' "$DATA_DIR/tokens.json"
}

create_first_key() {
  local json
  json=$(cd / && runuser -u porthop -- env PORTHOP_TOKENS="$DATA_DIR/tokens.json" PORTHOP_DOMAIN="$DOMAIN" \
    "$NODE" "$APP_ROOT/current/node_modules/porthop/bin/porthop.js" keys create --name owner --any-subdomain --json </dev/null)
  FIRST_KEY=$("$NODE" -p 'JSON.parse(process.argv[1]).token' "$json")
  FIRST_URL=$("$NODE" -p 'JSON.parse(process.argv[1]).url' "$json")
  FIRST_KEY_ID=$("$NODE" -p 'JSON.parse(process.argv[1]).id' "$json")
}

# A key nobody has seen must not outlive a failed installation.
revoke_unseen_key() {
  [[ -n ${FIRST_KEY_ID:-} && -x $NODE ]] || return 0
  (cd / && runuser -u porthop -- env PORTHOP_TOKENS="$DATA_DIR/tokens.json" \
    "$NODE" "$APP_ROOT/current/node_modules/porthop/bin/porthop.js" keys revoke "$FIRST_KEY_ID" </dev/null >/dev/null 2>&1) || true
}

cleanup_old() {
  local keep_release keep_node dir
  keep_release=$(readlink -f "$APP_ROOT/current")
  keep_node=$(readlink -f "$APP_ROOT/node")
  # Keep the active release and runtime plus the one before them.
  while IFS= read -r dir; do
    [[ $dir == "$keep_release" || $dir == "$PREV_RELEASE" ]] || rm -rf -- "$dir"
  done < <(find "$APP_ROOT/releases" -mindepth 1 -maxdepth 1 -type d)
  while IFS= read -r dir; do
    [[ $dir == "$keep_node" || $dir == "$PREV_NODE" ]] || rm -rf -- "$dir"
  done < <(find "$APP_ROOT/runtime" -mindepth 1 -maxdepth 1 -type d)
}

on_exit() {
  local status=$?
  trap - EXIT
  [[ -n $BUILD_DIR ]] && rm -rf -- "$BUILD_DIR"
  if [[ $STARTED == 1 && $COMPLETED != 1 ]]; then
    if [[ $ACTION == install ]]; then
      printf '%s: undoing the partial installation\n' "$PROG" >&2
      systemctl disable --now porthop >/dev/null 2>&1 || true
      revoke_unseen_key
      remove_if_managed "$SERVICE_FILE" "$WRAPPER" "$AVAILABLE" "$RENEW_HOOK"
      if [[ -L $ENABLED ]]; then rm -f "$ENABLED"; fi
      rm -rf -- "$APP_ROOT"
      systemctl daemon-reload >/dev/null 2>&1 || true
      if command -v nginx >/dev/null && nginx -t >/dev/null 2>&1; then systemctl reload nginx >/dev/null 2>&1 || true; fi
    elif [[ $ACTION == upgrade ]]; then
      printf '%s: restoring the previous release\n' "$PROG" >&2
      [[ -n $PREV_NODE ]] && point "$PREV_NODE" "$APP_ROOT/node"
      [[ -n $PREV_RELEASE ]] && point "$PREV_RELEASE" "$APP_ROOT/current"
      [[ -n $PREV_REVISION_ENV ]] && printf '%s\n' "$PREV_REVISION_ENV" >"$APP_ROOT/.revision.env"
      [[ -n $RELEASE && $RELEASE != "$PREV_RELEASE" ]] && rm -rf -- "$RELEASE"
      systemctl restart porthop >/dev/null 2>&1 || true
    fi
  fi
  exit "$status"
}

uninstall() {
  say "removing porthop for $DOMAIN"
  systemctl disable --now porthop >/dev/null 2>&1 || true
  remove_if_managed "$SERVICE_FILE" "$WRAPPER" "$AVAILABLE" "$RENEW_HOOK"
  if [[ -L $ENABLED ]]; then rm -f "$ENABLED"; fi
  rm -rf -- "$APP_ROOT"
  rm -f "$STATE_FILE"
  systemctl daemon-reload
  if command -v nginx >/dev/null && nginx -t >/dev/null 2>&1; then systemctl reload nginx >/dev/null 2>&1 || true; fi
  say 'porthop removed'
  printf 'kept: %s (keys), %s (admin password), /etc/letsencrypt/live/%s (certificate)\n' "$DATA_DIR" "$ETC_DIR" "$DOMAIN"
}

print_summary() {
  printf '\nporthop %s is running for %s\n\n' "$PKG_VERSION" "$DOMAIN"
  printf '  owner panel     https://%s/_admin\n' "$DOMAIN"
  printf '  panel password  sudo cat %s/admin.env\n' "$ETC_DIR"
  printf '  more keys       sudo porthop keys create --name laptop\n'
  if [[ -n ${FIRST_KEY:-} ]]; then
    printf '\nYour auth key (shown only once, keep it private):\n  %s\n' "$FIRST_KEY"
    printf '\nOn your computer (Node.js 20+):\n'
    printf '  npx porthop authtoken %s --server %s\n' "$FIRST_KEY" "$DOMAIN"
    printf '  npx porthop http 3000\n'
    printf '\nThat key also has a stable URL: %s\n' "$FIRST_URL"
  fi
  if ! getent ahosts "probe.$DOMAIN" >/dev/null 2>&1; then
    printf '\nnote: *.%s does not resolve from this server yet; new DNS records can take a few minutes.\n' "$DOMAIN"
  fi
}

main() {
  parse_args "$@"
  check_system
  load_state
  if [[ $ACTION == uninstall ]]; then
    set_paths
    uninstall
    return 0
  fi

  if [[ $ACTION == install ]]; then
    collect_inputs
    preflight
  else
    set_paths
    say "upgrading porthop for $DOMAIN"
    PREV_RELEASE=$(readlink -f "$APP_ROOT/current" 2>/dev/null || true)
    PREV_NODE=$(readlink -f "$APP_ROOT/node" 2>/dev/null || true)
    PREV_REVISION_ENV=$(cat "$APP_ROOT/.revision.env" 2>/dev/null || true)
  fi

  trap on_exit EXIT
  apt_install ca-certificates curl xz-utils openssl
  command -v nginx >/dev/null || apt_install nginx
  STARTED=1
  install -d -m 755 "$APP_ROOT" "$APP_ROOT/runtime"
  install_node
  install_release
  setup_accounts
  if [[ ! -f $CERT || ! -f $KEY ]]; then issue_certificate; fi
  point "$RELEASE" "$APP_ROOT/current"
  write_revision "$REVISION"
  write_unit
  write_wrapper
  if [[ $ACTION == install ]]; then
    write_edge
    fix_http2_for_old_nginx
    nginx -t >/dev/null 2>&1 || { nginx -t; fail 'Nginx rejected the porthop site'; }
    open_firewall
    # Before the server starts, so the printed key works the moment it shows.
    if ! has_keys; then create_first_key; fi
  fi
  start_and_check
  if ! systemctl enable --now nginx >/dev/null 2>&1; then
    journalctl -u nginx -n 20 --no-pager >&2 || true
    fail 'Nginx did not start (see the log above)'
  fi
  systemctl reload nginx || fail 'Nginx did not reload'
  check_https
  if [[ $ACTION == install ]]; then
    printf 'DOMAIN=%s\nPORT=%s\n' "$DOMAIN" "$PORT" >"$STATE_FILE"
    chmod 644 "$STATE_FILE"
  fi
  COMPLETED=1
  cleanup_old
  if [[ $ACTION == upgrade ]]; then
    say "porthop upgraded to $PKG_VERSION"
    has_keys || printf 'no auth keys yet; create one with: sudo porthop keys create --name laptop\n'
  else
    print_summary
  fi
}

main "$@"
