# Dev / pilot Docker Compose

Self-hosted stack from DEC2-16: PostgreSQL, RustFS (S3 API), Keycloak, the FastAPI `api`, the
`worker`, and a one-shot `migrate` service that `api` and `worker` wait for. Dev only: no TLS, no
backups (waits for DEC2-10).

## Start / stop / reset

```sh
cp deploy/.env.example deploy/.env      # then replace every CHANGE_ME
docker compose -f deploy/compose.yaml --env-file deploy/.env up --build
docker compose -f deploy/compose.yaml --env-file deploy/.env down        # stop
docker compose -f deploy/compose.yaml --env-file deploy/.env down -v     # stop and reset volumes
```

Ports are bound to `127.0.0.1`: API 8000, Keycloak 8080, RustFS 9000, PostgreSQL 5432.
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

## Keycloak

Realm `nanobim-dev` is imported from `deploy/keycloak/realm-dev.json`: public client
`nanobim-desktop` (PKCE S256, redirect `http://127.0.0.1/*`) and one synthetic user
`dev-user@nanobim.test` whose password is `KEYCLOAK_TEST_USER_PASSWORD` from `deploy/.env`.

## Desktop `desktop-config.json`

```json
{
  "issuer": "http://127.0.0.1:8080/realms/nanobim-dev",
  "authorizationEndpoint": "http://127.0.0.1:8080/realms/nanobim-dev/protocol/openid-connect/auth",
  "tokenEndpoint": "http://127.0.0.1:8080/realms/nanobim-dev/protocol/openid-connect/token",
  "clientId": "nanobim-desktop",
  "scopes": ["openid"],
  "apiBaseUrl": "http://127.0.0.1:8000"
}
```

## Verification status

`docker compose up` bringing every service healthy is **NOT_RUN** (no Docker in the authoring
sandbox); the owner OPS runs it. Only `apps/backend/tests/test_compose_static.py` is automated.
