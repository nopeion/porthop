#!/usr/bin/env bash
# One-shot: grey-cloud DNS for porthop.nopeion.dev + wildcard, then a Let's Encrypt
# cert. Not part of the minute timer. Requires a Cloudflare token that can edit
# DNS for nopeion.dev, in /var/lib/porthop/cloudflare.ini:
#   dns_cloudflare_api_token = <token>
set -euo pipefail
umask 077

INI=/var/lib/porthop/cloudflare.ini
ZONE=nopeion.dev
ORIGIN=89.144.20.156
NAMES=('porthop.nopeion.dev' '*.porthop.nopeion.dev')

if [[ ! -f "$INI" ]]; then
  printf 'missing %s\n' "$INI" >&2
  exit 1
fi
token=$(sed -n 's/^dns_cloudflare_api_token *= *//p' "$INI" | head -1 | tr -d '"' | tr -d "'")
if [[ -z "$token" ]]; then
  printf 'cloudflare.ini has no dns_cloudflare_api_token\n' >&2
  exit 1
fi

api() {
  curl --fail --silent --show-error \
    -H "Authorization: Bearer ${token}" \
    -H 'Content-Type: application/json' \
    "$@"
}

zone_id=$(api "https://api.cloudflare.com/client/v4/zones?name=${ZONE}" | /usr/bin/node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{const j=JSON.parse(s); if(!j.success||!j.result[0]) process.exit(1); process.stdout.write(j.result[0].id)})')

upsert() {
  local name="$1"
  local existing
  local qname=${name//\*/%2A}
  existing=$(api "https://api.cloudflare.com/client/v4/zones/${zone_id}/dns_records?type=A&name=${qname}")
  local id
  id=$(printf '%s' "$existing" | /usr/bin/node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{const j=JSON.parse(s); process.stdout.write((j.result&&j.result[0]&&j.result[0].id)||"")})')
  local body
  body=$(printf '{"type":"A","name":"%s","content":"%s","ttl":1,"proxied":false}' "$name" "$ORIGIN")
  if [[ -n "$id" ]]; then
    api -X PUT "https://api.cloudflare.com/client/v4/zones/${zone_id}/dns_records/${id}" --data "$body" >/dev/null
    printf 'updated A %s\n' "$name"
  else
    api -X POST "https://api.cloudflare.com/client/v4/zones/${zone_id}/dns_records" --data "$body" >/dev/null
    printf 'created A %s\n' "$name"
  fi
}

for name in "${NAMES[@]}"; do
  upsert "$name"
done

if ! dpkg -s python3-certbot-dns-cloudflare >/dev/null 2>&1; then
  DEBIAN_FRONTEND=noninteractive apt-get install -y python3-certbot-dns-cloudflare
fi

email=$(/usr/bin/node -e 'const fs=require("fs"),path=require("path"); const root="/etc/letsencrypt/accounts"; let email=""; try { for (const host of fs.readdirSync(root)) { const dir=path.join(root,host); for (const id of fs.readdirSync(dir)) { const p=path.join(dir,id,"regr.json"); if(!fs.existsSync(p)) continue; const j=JSON.parse(fs.readFileSync(p,"utf8")); const e=(j.body&&j.body.contact||[]).find(x=>String(x).startsWith("mailto:")); if(e){email=e.slice(7); break;} } if(email) break; } } catch {} process.stdout.write(email)' || true)
if [[ -z "$email" ]]; then
  email='71457901+nopeion@users.noreply.github.com'
fi

certbot certonly --dns-cloudflare \
  --dns-cloudflare-credentials "$INI" \
  --dns-cloudflare-propagation-seconds 30 \
  -d porthop.nopeion.dev -d '*.porthop.nopeion.dev' \
  --non-interactive --agree-tos --email "$email" \
  --keep-until-expiring

printf 'certificate ready\n'
