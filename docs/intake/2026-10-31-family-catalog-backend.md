# Intake brief: backend family catalog (`listFamilies`)

This brief scopes one intake. Issue bodies may cite it (it is committed on the feature branch) and must also cite the PRD and contracts named below.

## Goal
The desktop family catalog page (`apps/desktop/src/renderer/pages/family-catalog*.ts(x)`) works against the real backend. The backend serves `GET /families` (operationId `listFamilies`) over a tenant-wide family catalog, read-only, and a dev seed command fills that catalog so the page can be tried without an import pipeline (which is P6 and not in the contracts).

## What exists
- **Desktop:**
  - main already forwards `shared.listFamilies` (`apps/desktop/src/main/dispatcher.ts`, `FORWARDED_METHODS`);
  - the renderer page uses only `q` (trimmed, ≤200), `limit` and `cursor`, and maps a 422 to `INVALID_CURSOR` (`family-catalog-controller.ts`);
  - the dev mock serves it from `apps/desktop/dev/fixtures.ts`.

  No desktop change is needed.
- **Backend:** no family table, route or use case. The patterns to copy:
  - **The route:** `api/routes/projects.py` `list_projects` is a tenant-level list with `q`/`status`/`discipline` filters. It uses `resolve_caller`, `CursorBinding` with `filter_hash`, `decode_page_cursor`/`encode_cursor`, a 422 `CURSOR_INVALID` and a list `ETag`.
  - **Search:** `domain/cursor.py` and `escape_like`.
  - **Migrations:** `infra/migrations/versions/` (latest `0025_basis_versions.py`).
  - **The seed CLI:** `infra/seed.py` (`seed-tenant`, idempotent, `ON CONFLICT DO NOTHING`).

Contracts, binding as written (`docs/prd/contracts/openapi.yaml` `/families`, `schemas/family-list.json`, `schemas/family.json`, `desktop-bridge.json` `shared.listFamilies`):
- **Query:**
  - `cursor`;
  - `limit` (1–100, default 50);
  - `q` (maxLength 200);
  - `status`, `discipline` (strings);
  - `catalogId`, `typeId` (uuid).
- **200:** `family-list.json` `{ items: family[], nextCursor: string|null, snapshotToken? }`, with an `ETag` header. "Keyset cursor bound to caller/filter; max 100 rows, stable ordering."
- **`family.json`:**
  - `id`, `revisionId`, `catalogId` (uuid);
  - `name`, `category` (string);
  - `types[]` `{ id, name }`;
  - `qaState` (`PENDING` | `APPROVED` | `REJECTED`);
  - `revitMajor` (integer ≥ 2020).

  All fields are required, with `additionalProperties: false`.
- **Errors:** 400, 401, 403 and 404 use `error.json`.

PRD:
- **`13_CAD_Family_QTO.md` "Family Catalog":** filtering combines catalog + type + name. Category is a Revit classification, and is different from the catalog and from family/type. Search is normalized and case-insensitive but keeps the original name.
- **`19_Requirements.md` R2-FAMILY-01** (fixture `F-SYN-FAMILYFILTER`): never treat a family category as a family type, and the count must be correct.
- **`04_Du_lieu_va_versioning.md`:** FamilyRevision/FamilyType. A type belongs to a revision, and a type name is not a system-wide id.
- **`23_Backend_Python_va_web_ve_sau.md`:** keyset pagination conventions.

## Decisions (taken for this intake; confirm or edit before running)
1. **Data model** (new migration `0026_family_catalog`):
   - **`family_revisions`:** one row per family revision. Columns:
     - `tenant_id`, `id` (revisionId), `family_id`, `catalog_id`;
     - `name`, `category`, `discipline` (nullable text);
     - `qa_state` (check constraint on the three values), `revit_major` (check ≥ 2020);
     - `is_current` (bool), `created_at`, `revision`.
   - **Uniqueness:** at most one current revision per `(tenant_id, family_id)` (partial unique index).
   - **`family_types`:** `(tenant_id, id, family_revision_id, name)`. A type belongs to exactly one revision, and type names are not unique across revisions.
   - **The list** shows only current revisions. `id` in the response is `family_id`, and `revisionId` is the revision's id.
2. **Authorization:** any active user of the caller's tenant (`resolve_caller`). The catalog is tenant-wide, with no project scope and no extra capability, because no capability in `domain/capabilities.py` covers it and the PRD names none. Unknown or inactive callers get 401 as everywhere. Rows of another tenant are never visible.
3. **Filters** (all combine with AND):
   - **`q`:** a case-insensitive substring match on `name` (`ILIKE` with `escape_like`). Over 200 characters gives 400 `/query/q`.
   - **`status`:** matches `qa_state`. A value outside `PENDING`/`APPROVED`/`REJECTED` gives 400 `/query/status` `enum`.
   - **`discipline`:** an exact match on the stored `discipline`. It is not in `family.json`, so it is filter-only.
   - **`catalogId`:** an exact match. A malformed uuid gives 400 `/query/catalogId`.
   - **`typeId`:** families whose current revision has that type. A malformed uuid gives 400.
   - **No `category` filter:** the contract has none, so `q` never matches `category` or type names.
4. **Ordering and paging:**
   - **Order:** `lower(name), family_id`; the keyset cursor encodes that pair.
   - **The cursor binding:** `listFamilies`, tenant, caller, and the `filter_hash` of all five filters. A cursor reused under different filters or by another caller gives 422 `CURSOR_INVALID`.
   - **`limit`:** handled by `page_params`.
   - **`nextCursor` is `null` on the last page,** and paging the whole list returns each family exactly once.
5. **The list ETag:** `make_etag("family-list", tenant_id, max(revision))` over the returned page, like `listProjects`. `snapshotToken` is omitted.
6. **Response mapping:**
   - `types` are ordered by `name, id`;
   - every item validates against `family.json` (contract test);
   - no file hash, path or other column leaks.
7. **Dev seed:** `python -m nanobim_backend.infra.seed seed-families --issuer <url> --file <json>`.
   - **What it does:** loads a JSON array of families with their types into the tenant of that issuer.
   - **Idempotent:** it uses `ON CONFLICT DO NOTHING` on ids.
   - **Validation:** it validates each record (the enum and ≥ 2020) and refuses the whole file on the first invalid record, with a non-zero exit and no rows written.
   - **A sample file:** ship one in `deploy/` with about 12 families over 2 catalogs. It includes:
     - two revisions of one family, one of them current;
     - a type name that appears in two families;
     - each `qa_state`;
     - one family with no discipline.
   - **Docs:** document the command in `deploy/README.md`. Compose does not run it automatically.

## Tests (pytest with Postgres)
- **Tenant isolation:** another tenant's families are never listed.
- **Filters:** each filter alone and combined (`catalogId` + `typeId` + `q`). A type id that belongs only to a non-current revision matches nothing.
- **Category versus type:** a `q` equal to a category or a type name does not match on that field.
- **`q`:** case-insensitive, `%` and `_` are taken literally, and the original case is kept in `name`.
- **Paging:**
  - paging across 3 pages at `limit=5` returns every current family once, in order;
  - a cursor reused with a changed filter gives 422;
  - `limit` 0 or 101 gives 400.
- **Errors:** an invalid `status`, `catalogId` or `typeId` gives a 400 with the field pointer.
- **Schema:** every response validates against `family-list.json`.
- **The seed command:** idempotent on a rerun, rejects an invalid file without writing, and the sample file loads.

## Out of scope
- **Writes and lifecycle:** family import, upload, QA runs, approval, or any family write route (P6, no contract).
- **Detail:** a family detail route, previews or parameters.
- **Contracts:** `snapshotToken` and any contract change.
- **Desktop:** desktop and mock changes.

## Rules
- **Stack:** `apps/backend`, plus the sample file and the README in `deploy/`.
- **Gates:** ruff, mypy and pytest with Postgres.
- **Suggested order:**
  1. migration + repository + use case + route + tests (decisions 1–6);
  2. seed command + sample + README (decision 7), which depends on 1.
