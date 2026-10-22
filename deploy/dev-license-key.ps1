# Create the dev ES256 license signing key (P-256, PKCS#8 PEM). Never overwrites an existing key.
$ErrorActionPreference = 'Stop'
$dir = Join-Path $PSScriptRoot 'certs'
$key = Join-Path $dir 'license-signing-key.pem'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
if (Test-Path $key) {
    Write-Host "$key already exists; not overwriting"
    exit 0
}
openssl ecparam -name prime256v1 -genkey | openssl pkcs8 -topk8 -nocrypt -out $key
if ($LASTEXITCODE -ne 0) { throw 'openssl failed' }
Write-Host "Wrote $key"
