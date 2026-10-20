# Create a locally trusted dev certificate for Keycloak (needs mkcert: https://github.com/FiloSottile/mkcert).
$ErrorActionPreference = 'Stop'
$dir = Join-Path $PSScriptRoot 'certs'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
mkcert -install
mkcert -cert-file (Join-Path $dir 'localhost.pem') -key-file (Join-Path $dir 'localhost-key.pem') localhost 127.0.0.1
Write-Host "Wrote certificate and key to $dir"
