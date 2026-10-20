#!/usr/bin/env sh
# Create a locally trusted dev certificate for Keycloak (needs mkcert: https://github.com/FiloSottile/mkcert).
set -eu
dir="$(cd "$(dirname "$0")" && pwd)/certs"
mkdir -p "$dir"
mkcert -install
mkcert -cert-file "$dir/localhost.pem" -key-file "$dir/localhost-key.pem" localhost 127.0.0.1
chmod 644 "$dir/localhost.pem" "$dir/localhost-key.pem"  # the Keycloak container user must read them
echo "Wrote $dir/localhost.pem and $dir/localhost-key.pem"
