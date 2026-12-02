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
If 5432 or 9000 is already taken on the machine (another project's stack), set `POSTGRES_HOST_PORT` /
`RUSTFS_HOST_PORT` in `deploy/.env` (for example `15432` / `19000`) and use the same RustFS port in
`NANOBIM_S3_PUBLIC_ENDPOINT` (`http://127.0.0.1:19000`). Containers still talk to each other on 5432/9000.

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
`NANOBIM_S3_PUBLIC_ENDPOINT` (`http://127.0.0.1:9000` in `.env.example`). The api still talks to
RustFS at `http://rustfs:9000` internally, the same split as the Keycloak issuer. Left empty, the
internal endpoint is used; a value that is not an absolute `http(s)` URL stops the api at startup.

## Keycloak

Realm `nanobim-dev` is imported from `deploy/keycloak/realm-dev.json`: public client
`nanobim-desktop` (PKCE S256, redirect `http://127.0.0.1/*`) and two synthetic users:
`dev-user@nanobim.test` and `dev-admin@nanobim.test`. Both use the password
`KEYCLOAK_TEST_USER_PASSWORD` from `deploy/.env`. The admin holds the realm role
`nanobim-org-admin`, which grants `org.admin`; it grants no project membership or project
capabilities. The client's default `roles` scope includes realm roles in access tokens.

Dev only: the realm sets a 10-hour access token (`accessTokenLifespan`). The desktop does not renew
its access token yet, so with Keycloak's 5-minute default the app stops calling the API five minutes
after sign-in. A realm that was imported before this setting keeps the old value until it is
re-imported (`down -v`) or changed in the Keycloak admin console (Realm settings, Tokens).

## Tenant bootstrap

The API resolves the tenant from the token `iss`; an issuer with no tenant row gets **401**. The
one-shot `migrate` service therefore runs `upgrade` and then
`python -m nanobim_backend.infra.seed seed-tenant --issuer "$OIDC_ISSUER"`, so a fresh stack can sign in.
It then runs `python -m nanobim_backend.infra.seed ensure-bucket`, which creates
`OBJECT_STORE_BUCKET` with the api's own object store settings when missing (exit 0 when it exists,
1 with a message on stderr when RustFS is unreachable or refuses the request).

`seed-tenant` inserts the tenant with `ON CONFLICT (oidc_issuer) DO NOTHING` and prints the tenant id
(existing or new) to stdout. It is idempotent and safe to run concurrently; an existing tenant keeps
its `name`. `--issuer` must be an absolute `https://` URL without a trailing slash, equal to the
token `iss`; otherwise the command exits 2 with a message on stderr and writes nothing.

Run it by hand (for example for a second issuer):

```sh
docker compose -f deploy/compose.yaml --env-file deploy/.env run --rm migrate \
  sh -c 'python -m nanobim_backend.infra.seed seed-tenant --issuer https://localhost:8443/realms/nanobim-dev --name Dev'
```

## Family catalog seed

There is no family import pipeline yet, so `listFamilies` is empty on a dev stack. `seed-families`
loads families from a JSON file into the tenant of an issuer. Compose never runs it automatically.

It requires the tenant to exist: run `seed-tenant` first (the `migrate` service does this for
`OIDC_ISSUER`). An issuer with no tenant row exits 2 and writes nothing.

**Format**: a JSON array with one record per family revision (all keys required, no others):

```json
{"familyId": "uuid", "revisionId": "uuid", "catalogId": "uuid", "name": "str", "category": "str",
 "discipline": "str|null", "qaState": "PENDING|APPROVED|REJECTED", "revitMajor": 2024,
 "isCurrent": true, "types": [{"id": "uuid", "name": "str"}]}
```

A sample with 12 current families over 2 catalogs is in `deploy/seed/families.sample.json`. Type
names may repeat across families; type ids and revision ids must be unique.

**Validation** covers the whole file before any write. The first invalid record exits 2 with a
message on stderr naming the array index and field, and nothing is written. Invalid: a record that
is not an object or has unknown/missing keys; a malformed uuid; an empty or non-string
`name`/`category`; `qaState` outside the enum; `revitMajor` not an integer (or a bool) or below
2020; `isCurrent` not a bool. The file is also refused for invalid JSON, a non-array top level, a
duplicated `revisionId` or type `id`, or more than one `isCurrent: true` record per `familyId`.

**Semantics**: one transaction, `INSERT ... ON CONFLICT (id) DO NOTHING` on both tables, with the
tenant taken from the issuer. Rerunning is idempotent (exit 0, unchanged row counts); an existing
id with different content is left untouched, not updated. A `revisionId` owned by another tenant is
skipped and its types are not inserted. If a current revision conflicts with a *different* current
revision already stored for that `familyId`, the whole transaction rolls back and the command exits
1 with a message on stderr. On success it prints the counts of inserted revisions and types.

Run it with the file bind-mounted into the one-shot container:

```sh
docker compose -f deploy/compose.yaml --env-file deploy/.env run --rm \
  -v "$PWD/deploy/seed/families.sample.json:/seed/families.json:ro" migrate \
  sh -c 'python -m nanobim_backend.infra.seed seed-families --issuer "$NANOBIM_OIDC_ISSUER" --file /seed/families.json'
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

## What works

Checked by hand on Docker Desktop with Keycloak 26.4.0 (issue #619); only
`apps/backend/tests/test_compose_static.py` runs automatically.

`docker compose up --build` brings every service up (Keycloak, PostgreSQL, RustFS, migrate, api,
worker). The one-shot `migrate` service applies migrations, seeds the tenant and creates the object
store bucket. A desktop signed in against `https://localhost:8443/realms/nanobim-dev` can call the
API, create issues, upload images and download presigned files.

Two things to know:

- The mkcert root CA must be trusted by Windows (`mkcert -install`, run by the dev-certs script),
  otherwise the desktop cannot reach Keycloak.
- An antivirus that inspects HTTPS may block `https://localhost:8443` until the mkcert root is
  trusted.
