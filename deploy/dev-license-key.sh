#!/usr/bin/env sh
# Create the dev ES256 license signing key (P-256, PKCS#8 PEM). Never overwrites an existing key.
set -eu
dir="$(cd "$(dirname "$0")" && pwd)/certs"
key="$dir/license-signing-key.pem"
mkdir -p "$dir"
if [ -e "$key" ]; then
  echo "$key already exists; not overwriting"
  exit 0
fi
umask 077
openssl ecparam -name prime256v1 -genkey | openssl pkcs8 -topk8 -nocrypt -out "$key"
chmod 644 "$key"  # the api container user must read the read-only mount
echo "Wrote $key"
