#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

fail() { printf 'porthop installer: %s\n' "$1" >&2; exit 1; }

[[ ${EUID:-$(id -u)} -eq 0 ]] || fail 'run with sudo or as root'
[[ -r /etc/os-release ]] || fail 'cannot identify operating system'
. /etc/os-release
[[ "$ID" == ubuntu && "$VERSION_ID" == 24.04 ]] || fail 'initial installer supports Ubuntu 24.04 LTS only'
[[ "$(uname -m)" == x86_64 ]] || fail 'initial installer supports x86_64 only'

DOMAIN=${PORTHOP_DOMAIN:-}
EMAIL=${PORTHOP_EMAIL:-}
if [[ -z "$DOMAIN" ]]; then read -r -p 'Tunnel base domain (for example tunnel.example.com): ' DOMAIN; fi
if [[ -z "$EMAIL" ]]; then read -r -p 'Let’s Encrypt email: ' EMAIL; fi
DOMAIN=${DOMAIN,,}
[[ "$DOMAIN" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$ ]] || fail 'PORTHOP_DOMAIN must be a hostname without scheme or port'
[[ "$EMAIL" =~ ^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$ ]] || fail 'PORTHOP_EMAIL must be a valid email address'

command -v node >/dev/null || fail 'Node.js 20 or newer is required; install it before running this installer'
command -v npm >/dev/null || fail 'npm is required'
command -v systemctl >/dev/null || fail 'systemd is required'
command -v getent >/dev/null || fail 'getent is required'
command -v useradd >/dev/null || fail 'useradd is required'
command -v groupadd >/dev/null || fail 'groupadd is required'
command -v ss >/dev/null || fail 'iproute2 (ss) is required'
command -v git >/dev/null || fail 'git is required'
command -v tar >/dev/null || fail 'tar is required'
command -v sha256sum >/dev/null || fail 'coreutils is required'
command -v apt-get >/dev/null || fail 'apt-get is required'
command -v curl >/dev/null || fail 'curl is required'
command -v openssl >/dev/null || fail 'openssl is required'
node -e 'if (Number(process.versions.node.split(".")[0]) < 20) process.exit(1)' || fail 'Node.js 20 or newer is required'
getent ahosts "$DOMAIN" >/dev/null || fail "DNS for $DOMAIN is not resolving yet"
getent ahosts "probe.$DOMAIN" >/dev/null || fail "wildcard DNS for *.$DOMAIN is not resolving yet"

APP_ROOT=/opt/porthop
DATA_DIR=/var/lib/porthop
ETC_DIR=/etc/porthop
SERVICE_FILE=/etc/systemd/system/porthop.service
AVAILABLE="/etc/nginx/sites-available/porthop-$DOMAIN.conf"
ENABLED="/etc/nginx/sites-enabled/porthop-$DOMAIN.conf"
RENEW_HOOK="/etc/letsencrypt/renewal-hooks/deploy/porthop-$DOMAIN"
MARKER='# managed by porthop installer'
SOURCE_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)

if [[ -f "$APP_ROOT/.porthop-managed" ]]; then
  printf 'porthop is already installed at %s; use the configured update workflow\n' "$APP_ROOT"
  exit 0
fi
[[ ! -L "$APP_ROOT" && ! -e "$APP_ROOT" ]] || fail "$APP_ROOT already exists and is not a porthop installer-managed directory"
[[ ! -L "$SERVICE_FILE" && ! -e "$SERVICE_FILE" ]] || fail "$SERVICE_FILE already exists; refusing to replace an existing service"
[[ ! -L "$AVAILABLE" && ! -e "$AVAILABLE" && ! -L "$ENABLED" && ! -e "$ENABLED" ]] || fail "an Nginx site already exists for $DOMAIN"
[[ ! -L "$RENEW_HOOK" && ! -e "$RENEW_HOOK" ]] || fail "a Certbot renewal hook already exists at $RENEW_HOOK"
if ss -H -ltn '( sport = :8080 )' | grep -q .; then fail 'port 8080 is already in use'; fi
if ! command -v nginx >/dev/null; then
  if ss -H -ltn '( sport = :80 or sport = :443 )' | grep -q .; then
    fail 'ports 80/443 are occupied by another service; install Nginx manually and rerun'
  fi
  apt-get update
  apt-get install -y nginx
fi
nginx -t >/dev/null 2>&1 || fail 'existing Nginx configuration is invalid; fix it before installing porthop'
nginx_dump=$(nginx -T 2>&1)
if printf '%s\n' "$nginx_dump" | awk '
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
  fail 'Nginx uses a stream listener on port 443; this installer requires direct HTTP TLS termination'
fi
if printf '%s\n' "$nginx_dump" | grep -Fq "$DOMAIN"; then
  fail "an existing Nginx configuration already mentions $DOMAIN; resolve the conflict manually"
fi

CERT="/etc/letsencrypt/live/$DOMAIN/fullchain.pem"
KEY="/etc/letsencrypt/live/$DOMAIN/privkey.pem"
CLOUDFLARE_CREDENTIALS=/etc/letsencrypt/cloudflare-porthop.ini
CLOUDFLARE_TOKEN=${PORTHOP_CLOUDFLARE_API_TOKEN:-}
if [[ ! -f "$CERT" || ! -f "$KEY" ]]; then
  if [[ -z "$CLOUDFLARE_TOKEN" ]]; then
    read -r -s -p 'Cloudflare DNS API token with zone DNS edit access: ' CLOUDFLARE_TOKEN
    printf '\n'
  fi
  [[ -n "$CLOUDFLARE_TOKEN" && "$CLOUDFLARE_TOKEN" != *$'\n'* ]] || fail 'a valid Cloudflare DNS API token or an existing wildcard certificate is required'
  if ! command -v certbot >/dev/null; then
    apt-get update
    apt-get install -y certbot
  fi
  if ! dpkg-query -W -f='${Status}' python3-certbot-dns-cloudflare 2>/dev/null | grep -q 'install ok installed'; then
    command -v apt-get >/dev/null || fail 'apt-get is required to install the Cloudflare Certbot plugin'
    apt-get update
    apt-get install -y python3-certbot-dns-cloudflare
  fi
  [[ ! -L "$CLOUDFLARE_CREDENTIALS" ]] || fail 'Cloudflare credentials path must not be a symlink'
  if [[ ! -f "$CLOUDFLARE_CREDENTIALS" ]]; then
    credential_tmp=$(mktemp /etc/letsencrypt/.porthop-cloudflare.XXXXXXXX)
    printf 'dns_cloudflare_api_token = %s\n' "$CLOUDFLARE_TOKEN" > "$credential_tmp"
    chmod 600 "$credential_tmp"
    mv "$credential_tmp" "$CLOUDFLARE_CREDENTIALS"
  fi
  chown root:root "$CLOUDFLARE_CREDENTIALS"
  chmod 600 "$CLOUDFLARE_CREDENTIALS"
  certbot certonly --non-interactive --agree-tos --email "$EMAIL" \
    --dns-cloudflare --dns-cloudflare-credentials "$CLOUDFLARE_CREDENTIALS" \
    --dns-cloudflare-propagation-seconds 60 -d "$DOMAIN" -d "*.$DOMAIN"
fi
[[ -f "$CERT" && -f "$KEY" ]] || fail 'wildcard certificate was not issued'

install_started=0
rollback() {
  status=$?
  trap - EXIT
  if [[ "$install_started" == 1 && "$status" -ne 0 ]]; then
    systemctl stop porthop >/dev/null 2>&1 || true
    systemctl disable porthop >/dev/null 2>&1 || true
    rm -f "$ENABLED" "$AVAILABLE" "$SERVICE_FILE" "$RENEW_HOOK"
    rm -rf -- "$APP_ROOT"
    systemctl daemon-reload >/dev/null 2>&1 || true
    if nginx -t >/dev/null 2>&1; then systemctl reload nginx >/dev/null 2>&1 || true; fi
  fi
  exit "$status"
}
trap rollback EXIT
install_started=1

if ! getent group porthop >/dev/null; then groupadd --system porthop; fi
if ! id porthop >/dev/null 2>&1; then useradd --system --gid porthop --shell /usr/sbin/nologin --home-dir "$DATA_DIR" --no-create-home porthop; fi
if [[ -L "$DATA_DIR" || ( -e "$DATA_DIR" && ! -d "$DATA_DIR" ) ]]; then fail "invalid data directory: $DATA_DIR"; fi
if [[ ! -e "$DATA_DIR" ]]; then install -d -m 750 -o porthop -g porthop "$DATA_DIR"; fi
[[ "$(stat -c '%U:%G' "$DATA_DIR")" == 'porthop:porthop' ]] || fail "$DATA_DIR must be owned by porthop:porthop"
if [[ -L "$DATA_DIR/tokens.json" || ( -e "$DATA_DIR/tokens.json" && ! -f "$DATA_DIR/tokens.json" ) ]]; then
  fail "invalid tokens file: $DATA_DIR/tokens.json"
fi
if [[ ! -f "$DATA_DIR/tokens.json" ]]; then
  printf '{"schema_version":1,"tokens":{}}\n' > "$DATA_DIR/tokens.json"
  chown porthop:porthop "$DATA_DIR/tokens.json"
  chmod 600 "$DATA_DIR/tokens.json"
else
  [[ "$(stat -c '%U:%G' "$DATA_DIR/tokens.json")" == 'porthop:porthop' ]] || fail 'existing tokens file must be owned by porthop:porthop'
  chmod 600 "$DATA_DIR/tokens.json"
fi
if [[ -L "$ETC_DIR" || ( -e "$ETC_DIR" && ! -d "$ETC_DIR" ) ]]; then fail "invalid configuration directory: $ETC_DIR"; fi
if [[ ! -e "$ETC_DIR" ]]; then install -d -m 750 -o root -g porthop "$ETC_DIR"; fi
if [[ -L "$ETC_DIR/admin.env" || ( -e "$ETC_DIR/admin.env" && ! -f "$ETC_DIR/admin.env" ) ]]; then
  fail "invalid admin password file: $ETC_DIR/admin.env"
fi
if [[ ! -f "$ETC_DIR/admin.env" ]]; then
  admin_tmp=$(mktemp "$ETC_DIR/.admin.env.XXXXXXXX")
  printf 'PORTHOP_ADMIN_PASSWORD=%s\n' "$(openssl rand -hex 32)" > "$admin_tmp"
  chown root:porthop "$admin_tmp"
  chmod 640 "$admin_tmp"
  mv "$admin_tmp" "$ETC_DIR/admin.env"
fi
grep -q '^PORTHOP_ADMIN_PASSWORD=.' "$ETC_DIR/admin.env" || fail "$ETC_DIR/admin.env must define PORTHOP_ADMIN_PASSWORD"
chown root:porthop "$ETC_DIR/admin.env"
chmod 640 "$ETC_DIR/admin.env"

revision=$(git -C "$SOURCE_DIR" rev-parse HEAD)
install -d -m 755 "$APP_ROOT" "$APP_ROOT/releases"
release="$APP_ROOT/releases/$revision"
if [[ ! -f "$release/.build-complete" ]]; then
  build_dir=$(mktemp -d "$APP_ROOT/releases/.build-XXXXXXXX")
  git -C "$SOURCE_DIR" archive "$revision" | tar -x -C "$build_dir"
  (cd "$build_dir" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund)
  printf '%s\n' "$revision" > "$build_dir/.revision"
  touch "$build_dir/.build-complete"
  chown -R root:root "$build_dir"
  chmod -R a+rX "$build_dir"
  chmod 755 "$build_dir"
  mv "$build_dir" "$release"
fi
ln -sfn "$release" "$APP_ROOT/current"
printf 'PORTHOP_REVISION=%s\n' "$revision" > "$APP_ROOT/.revision.env.next"
mv -f "$APP_ROOT/.revision.env.next" "$APP_ROOT/.revision.env"
touch "$APP_ROOT/.porthop-managed"

NODE_BIN=$(command -v node)
cat > "$SERVICE_FILE" <<UNIT
$MARKER
[Unit]
Description=porthop tunnel server
After=network-online.target
Wants=network-online.target

[Service]
User=porthop
Group=porthop
WorkingDirectory=$APP_ROOT/current
EnvironmentFile=-$APP_ROOT/.revision.env
EnvironmentFile=-$ETC_DIR/admin.env
ExecStart=$NODE_BIN $APP_ROOT/current/bin/porthop.js server --domain $DOMAIN --host 127.0.0.1 --port 8080 --tokens $DATA_DIR/tokens.json --ask-port 0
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

map_name="porthop_upgrade_$(printf '%s' "$DOMAIN" | sha256sum | cut -c1-8)"
cat > "$AVAILABLE" <<NGINX
$MARKER
map \$http_upgrade \$$map_name {
    default upgrade;
    '' close;
}

server {
    listen 80;
    server_name $DOMAIN *.$DOMAIN;
    location / { return 301 https://\$host\$request_uri; }
}

server {
    listen 443 ssl http2;
    server_name $DOMAIN *.$DOMAIN;
    ssl_certificate $CERT;
    ssl_certificate_key $KEY;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection \$$map_name;
        proxy_set_header Authorization \$http_authorization;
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
ln -s "$AVAILABLE" "$ENABLED"
nginx -t
install -d -m 755 /etc/letsencrypt/renewal-hooks/deploy
cat > "$RENEW_HOOK" <<HOOK
#!/usr/bin/env bash
set -Eeuo pipefail
$MARKER
if [[ "\${RENEWED_LINEAGE:-}" == "/etc/letsencrypt/live/$DOMAIN" ]]; then
  nginx -t
  systemctl reload nginx
fi
HOOK
chmod 755 "$RENEW_HOOK"
systemctl daemon-reload
systemctl enable --now porthop

healthy=false
for _ in $(seq 1 30); do
  if curl --fail --silent --max-time 2 -H "Host: $DOMAIN" http://127.0.0.1:8080/_health | grep -Fq "$revision"; then
    healthy=true
    break
  fi
  sleep 1
done
[[ "$healthy" == true ]] || fail 'porthop failed its local health check'
systemctl enable --now nginx >/dev/null
systemctl reload nginx
curl --fail --silent --show-error --max-time 10 "https://$DOMAIN/_health" | grep -Fq "$revision"
printf 'porthop installed for %s\n' "$DOMAIN"
printf 'panel: https://%s/_admin\n' "$DOMAIN"
printf 'admin password file: %s/admin.env (root:porthop, mode 0640)\n' "$ETC_DIR"
trap - EXIT
