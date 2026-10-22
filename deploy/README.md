# Dev / pilot Docker Compose

Self-hosted stack from DEC2-16: PostgreSQL, RustFS (S3 API), Keycloak, the FastAPI `api`, the
`worker`, and a one-shot `migrate` service that `api` and `worker` wait for. Dev only: no production TLS, no
backups (waits for DEC2-10). Keycloak is served over HTTPS (DEC2-04) with a local mkcert certificate.

## Dev certificate (once)

Install [mkcert](https://github.com/FiloSottile/mkcert), then run `deploy/dev-certs.sh` (or
`deploy/dev-certs.ps1` on Windows). It runs `mkcert -install` and writes
`deploy/certs/localhost.pem` and `deploy/certs/localhost-key.pem` for `localhost` and `127.0.0.1`.
`deploy/certs/` is git-ignored; never commit certificates or keys. The desktop main process uses
Electron `net.fetch`, which reads the Windows certificate store where mkcert installs its root, so
no `NODE_EXTRA_CA_CERTS` is needed.

## License signing key (once)

Run `deploy/dev-license-key.sh` (or `deploy/dev-license-key.ps1`; both need `openssl`). It writes
the git-ignored `deploy/certs/license-signing-key.pem` (P-256, PKCS#8) and never overwrites an
existing key. Compose mounts it read-only into `api`, which signs the `getEntitlements` license
token with it and refuses to start without it. `NANOBIM_LICENSE_MODULES` in `deploy/.env` lists the
enabled module ids (`core` in `.env.example`).

## Start / stop / reset

```sh
cp deploy/.env.example deploy/.env      # then replace every CHANGE_ME
docker compose -f deploy/compose.yaml --env-file deploy/.env up --build
docker compose -f deploy/compose.yaml --env-file deploy/.env down        # stop
docker compose -f deploy/compose.yaml --env-file deploy/.env down -v     # stop and reset volumes
```

Ports are bound to `127.0.0.1`: API 8000, Keycloak 8443 (HTTPS only, HTTP disabled), RustFS 9000, PostgreSQL 5432.
The `worker` entry point is a placeholder until the job runner lands, so it exits until then.

## Image tags

| Service | Image |
| --- | --- |
| postgres | `postgres:17.6` |
| rustfs | `rustfs/rustfs:1.0.0-alpha.69` |
| keycloak | `quay.io/keycloak/keycloak:26.4.0` |
| api / worker / migrate | built from `apps/backend/Dockerfile` (`python:3.12-slim`, uv `0.8.22`) |

The tags were chosen without network access to the registries; confirm they pull (and bump to the
current stable release if not) when first running the stack. `compose.yaml` is the source of truth.

## Presigned object URLs

The `api` presigns S3 `PUT`/`GET` URLs for the desktop app, which runs on the host. SigV4 signs the
`Host` header, so the URLs must be signed for an address the host can reach: set
`NANOBIM_S3_PUBLIC_ENDPOINT` (`http://localhost:9000` in `.env.example`). The api still talks to
RustFS at `http://rustfs:9000` internally, the same split as the Keycloak issuer. Left empty, the
internal endpoint is used; a value that is not an absolute `http(s)` URL stops the api at startup.

## Keycloak

Realm `nanobim-dev` is imported from `deploy/keycloak/realm-dev.json`: public client
`nanobim-desktop` (PKCE S256, redirect `http://127.0.0.1/*`) and two synthetic users:
`dev-user@nanobim.test` and `dev-admin@nanobim.test`. Both use the password
`KEYCLOAK_TEST_USER_PASSWORD` from `deploy/.env`. The admin holds the realm role
`nanobim-org-admin`, which grants `org.admin`; it grants no project membership or project
capabilities. The client's default `roles` scope includes realm roles in access tokens.

## Tenant bootstrap

The API resolves the tenant from the token `iss`; an issuer with no tenant row gets **401**. The
one-shot `migrate` service therefore runs `upgrade` and then
`python -m nanobim_backend.infra.seed seed-tenant --issuer "$OIDC_ISSUER"`, so a fresh stack can sign in.

`seed-tenant` inserts the tenant with `ON CONFLICT (oidc_issuer) DO NOTHING` and prints the tenant id
(existing or new) to stdout. It is idempotent and safe to run concurrently; an existing tenant keeps
its `name`. `--issuer` must be an absolute `https://` URL without a trailing slash, equal to the
token `iss`; otherwise the command exits 2 with a message on stderr and writes nothing.

Run it by hand (for example for a second issuer):

```sh
docker compose -f deploy/compose.yaml --env-file deploy/.env run --rm migrate \
  sh -c 'python -m nanobim_backend.infra.seed seed-tenant --issuer https://localhost:8443/realms/nanobim-dev --name Dev'
```

## Desktop `desktop-config.json`

```json
{
  "issuer": "https://localhost:8443/realms/nanobim-dev",
  "authorizationEndpoint": "https://localhost:8443/realms/nanobim-dev/protocol/openid-connect/auth",
  "tokenEndpoint": "https://localhost:8443/realms/nanobim-dev/protocol/openid-connect/token",
  "clientId": "nanobim-desktop",
  "scopes": ["openid"],
  "apiBaseUrl": "http://127.0.0.1:8000"
}
```

The API may stay on `http://127.0.0.1:8000` for an unpackaged dev desktop (the config loader allows
exactly the `127.0.0.1` loopback); a packaged app needs an HTTPS `apiBaseUrl`.

## Verification status

`docker compose up` bringing every service healthy is **NOT_RUN** (no Docker in the authoring
sandbox); the owner OPS runs it. Only `apps/backend/tests/test_compose_static.py` is automated.
Signing in from the unpackaged desktop against `https://localhost:8443/realms/nanobim-dev` is also
**NOT_RUN** until OPS has run the certificate script and the stack.
