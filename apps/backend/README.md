# NanoBIM backend

Python 3.12 uv project. Layout under `src/nanobim_backend/`:

- `api` – FastAPI routers and HTTP mapping (the only HTTP boundary)
- `app` – use cases
- `domain` – pure rules (no framework, ORM or I/O imports; enforced by `tests/test_layering.py`)
- `infra` – SQLAlchemy, Alembic, object store, settings
- `worker` – job runner (separate process)

## Setup and checks

```sh
cd apps/backend
uv sync --frozen
uv run --frozen ruff check . && uv run --frozen ruff format --check .
uv run --frozen mypy
uv run --frozen pytest -q
```

Database tests start a temporary localhost PostgreSQL cluster. Put `initdb` and `pg_ctl` on
`PATH` (for example, `/usr/lib/postgresql/15/bin` on Debian with PostgreSQL 15) and run as a
non-root user. DB tests skip only when `initdb` is absent; an incomplete installation fails.
Each test module gets a database cloned from a migrated template. Teardown stops the cluster
and checks `pg_ctl status` before deleting its directory, including after startup or test failure.

## Configuration

Environment variables (all required): `NANOBIM_DATABASE_URL`, `NANOBIM_OBJECT_STORE_ENDPOINT`,
`NANOBIM_OBJECT_STORE_BUCKET`, `NANOBIM_OIDC_ISSUER`, `NANOBIM_OIDC_AUDIENCE`, `NANOBIM_CURSOR_SECRET` (cursor HMAC key, at least
32 bytes, never logged).
Optional: `NANOBIM_OBJECT_STORE_ACCESS_KEY` and `NANOBIM_OBJECT_STORE_SECRET_KEY` (set together; never
logged), `NANOBIM_OBJECT_STORE_REGION` (default `us-east-1`),
`NANOBIM_OIDC_DISCOVERY_URL` (where OIDC discovery/JWKS are *fetched*; default
`{issuer}/.well-known/openid-configuration`. `iss` is still compared to `NANOBIM_OIDC_ISSUER`).

License signing (interim `getEntitlements`, DEC2-18): the **api** requires
`NANOBIM_LICENSE_SIGNING_KEY_FILE`, a PEM EC private key on curve P-256 (startup fails with
`ConfigError` otherwise; the key is never logged). Create a dev key with `deploy/dev-license-key.sh`
(or `deploy/dev-license-key.ps1`); it writes the git-ignored `deploy/certs/license-signing-key.pem`
and never overwrites an existing key. `NANOBIM_LICENSE_MODULES` is a comma-separated list of unique
module ids (1-100 characters each; default empty, so `modules: []`). The worker needs neither.

## Run locally

```sh
export NANOBIM_DATABASE_URL=postgresql+psycopg://user:pw@localhost:5432/nanobim
export NANOBIM_OBJECT_STORE_ENDPOINT=http://localhost:9000
export NANOBIM_OBJECT_STORE_BUCKET=nanobim
export NANOBIM_OIDC_ISSUER=https://idp.example
export NANOBIM_OIDC_AUDIENCE=nanobim-api
export NANOBIM_CURSOR_SECRET=$(openssl rand -hex 32)

uv run python -m nanobim_backend.worker --check
uv run uvicorn --factory nanobim_backend.api.main:create_app_from_env
```

FastAPI's generated `/docs` and `/openapi.json` are disabled; the contract is `docs/prd/contracts`.

## Starting checks

`POST /v2/projects/{projectId}/checks` requires `model.read` and an `Idempotency-Key`.
It accepts a stored COMPLETE or PARTIAL model snapshot and returns a QUEUED job with HTTP 202;
acceptance does not mean the check succeeded. RECEIVING snapshots and archived projects are refused.

A VIEWER can start a check through `model.read`, but cancelling a job requires `member.write`.
This permission asymmetry is an accepted decision for check runs: a viewer must ask a member with
`member.write` to cancel. Worker execution is delivered separately from the acceptance route.

## Migrations

With the required configuration set, run `uv run python -m nanobim_backend.infra.migrate upgrade`
once before rollout. Concurrent invocations serialize on the documented PostgreSQL advisory lock
in `infra/migrate.py`. Application factories and Uvicorn workers do not run migrations.
