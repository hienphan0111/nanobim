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

## Configuration

Environment variables (all required): `NANOBIM_DATABASE_URL`, `NANOBIM_OBJECT_STORE_ENDPOINT`,
`NANOBIM_OBJECT_STORE_BUCKET`, `NANOBIM_OIDC_ISSUER`, `NANOBIM_OIDC_AUDIENCE`.

## Run locally

```sh
export NANOBIM_DATABASE_URL=postgresql+psycopg://user:pw@localhost:5432/nanobim
export NANOBIM_OBJECT_STORE_ENDPOINT=http://localhost:9000
export NANOBIM_OBJECT_STORE_BUCKET=nanobim
export NANOBIM_OIDC_ISSUER=https://idp.example
export NANOBIM_OIDC_AUDIENCE=nanobim-api

uv run python -m nanobim_backend.worker --check
uv run uvicorn --factory nanobim_backend.api.main:create_app_from_env
```

FastAPI's generated `/docs` and `/openapi.json` are disabled; the contract is `docs/prd/contracts`.
