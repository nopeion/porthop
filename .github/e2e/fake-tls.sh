#!/usr/bin/env bash
# CI only: make <domain> and probe.<domain> resolve to this machine and give
# it a wildcard certificate from a throwaway CA that the system and Node trust.
set -euo pipefail
domain=$1
dir=$(mktemp -d)

openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj '/CN=porthop CI CA' \
  -keyout "$dir/ca.key" -out "$dir/ca.crt" 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj "/CN=$domain" \
  -keyout "$dir/leaf.key" -out "$dir/leaf.csr" 2>/dev/null
printf 'subjectAltName=DNS:%s,DNS:*.%s\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n' \
  "$domain" "$domain" >"$dir/ext"
openssl x509 -req -in "$dir/leaf.csr" -CA "$dir/ca.crt" -CAkey "$dir/ca.key" -CAcreateserial \
  -days 2 -extfile "$dir/ext" -out "$dir/leaf.crt" 2>/dev/null

sudo install -d -m 755 "/etc/letsencrypt/live/$domain"
cat "$dir/leaf.crt" "$dir/ca.crt" | sudo tee "/etc/letsencrypt/live/$domain/fullchain.pem" >/dev/null
sudo install -m 600 "$dir/leaf.key" "/etc/letsencrypt/live/$domain/privkey.pem"
sudo cp "$dir/ca.crt" /usr/local/share/ca-certificates/porthop-ci.crt
sudo update-ca-certificates >/dev/null
printf '127.0.0.1 %s probe.%s\n' "$domain" "$domain" | sudo tee -a /etc/hosts >/dev/null
printf 'NODE_EXTRA_CA_CERTS=%s\n' "$dir/ca.crt" >>"$GITHUB_ENV"
