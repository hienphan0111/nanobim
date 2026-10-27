# Intake brief: backend model registry, `listModels` and `bindModel` (R2-REVIT-03)

This brief scopes one intake. Issue bodies may cite it (it is committed on the feature branch) and must also cite the PRD and contracts named below.

## Goal
The backend serves `listModels` and `bindModel`, the shared model registry of a project. The desktop project models page (`apps/desktop/src/renderer/pages/project-models*`) then runs against the real backend; main already forwards `shared.listModels` and `shared.bindModel`.

Contracts, binding and implemented exactly as written, with no new contract locked:
- `openapi.yaml` paths `/projects/{projectId}/models` GET and POST;
- `operation-catalog.csv` rows `listModels` and `bindModel`, including their auth and precondition columns;
- schemas `model-list.json`, `model-binding.json`, `model-bind.json`.

PRD:
- `19_Requirements.md` § R2-REVIT-03: binding uses a stable identity, lineage and session; a name or path is never the unique key; two files with the same name never merge; Save As/copy needs a lineage resolution.
- `04_Du_lieu_va_versioning.md`: the `ModelBinding` entity, with a unique active binding per project and identity; cross-project binding needs an explicit policy. Also the section "Stale và lineage".
- `06_Revit_MCP_va_thao_tac.md`: the model binding states.
- `23_Backend_Python_va_web_ve_sau.md` § reconcile local → shared: model matching by document key and lineage, and NEW is created on the server only with `project.manage`.
- `19_Requirements.md` § R2-PROJECT-04: a clone never carries model bindings.

## Decisions (taken for this intake; confirm or edit before running)
1. **Storage.** A migration adds a `model_bindings` table with these columns:
   - `id` uuid, `tenant_id`, `project_id`;
   - `document_key` text (1–512 characters), `identity_kind`;
   - `lineage_id` uuid, `display_name` text (1–255 characters), `discipline` text (nullable, ≤ 64 characters);
   - `state`, `revision` int, `bound_by_user_id`, `bound_by_device_id`, `created_at`.

   **Uniqueness:** a unique index on `(tenant_id, identity_kind, document_key)`. A model identity is bound at most once per tenant, because cross-project binding has no policy yet. This DB constraint is the authority for both duplicate cases in decision 4, including under concurrency.
2. **Identity rules.**
   - **`documentKey`** is an opaque resolver key, compared byte for byte. The backend never derives it from or matches it against `displayName`. It never appears in logs, audit or events.
   - **`SESSION_ONLY`** identities are not shared, so a session UUID never becomes a persistent identity. They get 422 `SESSION_ONLY_NOT_SHARED`.
   - **`lineageDecisionId`:** no lineage-review entity exists yet, so any request carrying it gets 422 `LINEAGE_REVIEW_UNAVAILABLE`. Each new binding gets a fresh `lineageId` (a new uuid, the lineage root).
3. **State.** The server has no view of which models are open in which Revit session.
   - **Stored state:** it stores and returns only `CLOSED` ("registered; no live session known to the server") for every binding. Every bind sets `CLOSED`.
   - **Runtime states:** `UNBOUND`, `MATCHED`, `MISMATCH`, `AMBIGUOUS` and `STALE` belong to the agent and add-in, which overlay them later. The server never stores or derives them.
   - **`revision`:** starts at 1.
4. **`bindModel`** (`POST`, Idempotency-Key required, standard replay and 409 on a payload mismatch).
   - **Capability:** `project.manage` on the project, through `require_project_capability`. An archived project is refused, as for other non-read capabilities. Another tenant's project gets 404.
   - **`deviceSessionId`** is the caller's enrolled device id (f52 `devices`). It must be a device of the calling user in the same tenant that is `ACTIVE` and not expired, evaluated on the locked device row. Otherwise the request gets 422 `DEVICE_SESSION_INVALID`, and the response never says why.
   - **Lock order:** the established PY-9 order is project scope → device → insert.
   - **Duplicates:** an identity already bound in the **same** project gets 409 `MODEL_ALREADY_BOUND` with `details.modelId` (the existing binding). One bound in **another** project of the tenant gets 409 `MODEL_BOUND_ELSEWHERE`, with no details, so other projects' ids are not leaked. A unique violation from a concurrent bind maps to the same codes after a re-read.
   - **Success:** 201 with `model-binding` and `ETag` (the existing etag helper over id+revision), plus one audit entry `model.bind` holding `modelId` and `identityKind` only.
5. **`listModels`** (`GET`).
   - **Capability:** `project.read`, with `allow_archived=True`.
   - **Pagination:** keyset with the existing cursor helpers. Ordering is `created_at DESC, id DESC`. The cursor is bound to caller and filter. `limit` is 1–100 with a default of 50; a bad cursor gets 422.
   - **Filters**, all SQL predicates and never a post-filter:
     - `q`: a case-insensitive substring of `display_name`, with LIKE wildcards escaped and at most 200 characters;
     - `status`: one of the `model-binding.state` enum values, otherwise 422;
     - `discipline`: an exact match.
   - **Response:** `nextCursor` is `null` on the last page, and `snapshotToken` is omitted.
6. **Clone.** `cloneProject` never copies bindings. Add a regression test: clone a project with a binding, and the clone's `listModels` is empty.

## Out of scope
- Unbind or archive of a binding.
- Lineage review (`lineageDecisionId`), Save As/copy resolution.
- Runtime state overlay by the agent.
- `local.listModels`/`local.bindModel` in the agent.
- Events for bindings.
- Any desktop change: forwarding and the page already exist.

## Rules
- **Stack:** backend only (`apps/backend`), using its patterns:
  - `require_project_capability`, idempotency, the cursor helpers;
  - SQL repos under `infra/`, the unit of work and the audit repo.
- **Tests:** pytest, including Postgres integration where the other repos have it. Each response is validated against its schema by `tests/contract_harness.py`. Tests cover:
  - every error code above;
  - tenant isolation;
  - the unique-violation race (two concurrent binds of the same identity → one 201 and one 409);
  - the keyset ordering across pages;
  - the `q` wildcard escaping;
  - the archived project rules;
  - the sentinel that `documentKey` never appears in log output or audit.
- **Suggested order:**
  1. Migration, domain and repository for `model_bindings`.
  2. `bindModel` route.
  3. `listModels` route.
  4. Clone regression test and the contract-level checks.
