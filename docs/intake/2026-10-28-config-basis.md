# Intake brief: versioned project config and project basis on the backend (BE-GAP-09, R2-PROJECT-05)

This brief scopes one intake. Issue bodies may cite it (it is committed on the feature branch) and must also cite the PRD and contracts named below.

## Goal
A project has an immutable, versioned effective config (tenant defaults → project overrides) and a versioned basis (the exact approved source revisions a project's technical work rests on). A `project.manage` member publishes a new config version against the current one. A member proposes a basis version, and a `technical.approve` member who did not propose it approves or rejects it. Every read returns the ETag the next mutation needs, so the client never guesses a `versionId` or an etag.

This intake is backend and contracts only. The desktop project-settings page is the next intake.

Contracts:
- **Binding as written:**
  - `publishProjectConfig` (`POST /projects/{projectId}/config-versions`, `config-publish.json` → `config-version.json`);
  - `approveBasis` (`POST /projects/{projectId}/basis-versions/{versionId}/approvals`, `approval-decision.json` → `approval-record.json`).
  - Both require Idempotency-Key and If-Match.
- **Locked by issue 1 of this intake:** `getConfigVersion`, `listBasisVersions` and `createBasisVersion` (decision 1).

PRD:
- **`23_Backend_Python_va_web_ve_sau.md`:** the BE-GAP table, row BE-GAP-09, and the contract-change checklist above the table.
- **`04_Du_lieu_va_versioning.md`:**
  - the entities `ProjectConfigVersion` ("APPROVED bất biến; defaults provenance rõ") and `ProjectBasisVersion` ("Source active ≠ basis approved; change creates version");
  - the "Stale và lineage" section.
- **`07_Du_an_tai_lieu_cong_tac.md`:** "Project basis liệt kê exact approved source revisions".
- **`02_PRD_vai_tro_va_quyen.md`:** `technical.approve` approves basis independently of `org.admin`/`project.manage`.
- **`05_API_va_hop_dong.md`:** `publishProjectConfig` needs `project.manage`.
- **`19_Requirements.md` § R2-PROJECT-05:**
  - **Fixture:** F-SYN-CONFIG.
  - **Tests:** TC2-PROJECT-05-P and TC2-PROJECT-05-N in `docs/prd/planning/test-cases.csv`.

What exists:
- **Projects:** `app/projects.py`, with `create_project` and `clone_project`; clone has a `copyConfig` flag.
- **Reference approval, the pattern to copy:** `app/references.py` `approve_reference`:
  - the lock order;
  - dual control (`DUAL_CONTROL`);
  - `make_etag`/`matches` and `PRECONDITION_FAILED_STALE`;
  - the `approval_records` append-only trigger.
  - Note that `approval_records` has a foreign key to `project_references` only.
- **Values validation:** `domain/settings.py`, with `effective_hash`, `merge_values`, `looks_like_secret` and the `validate_save` style of collecting every problem.
- **Common pieces:** `app/idempotency.run_idempotent`, the audit repo, keyset cursors (`infra/cursor.py`), and the error codes in `app/messages.py`.
- **Config keys:** the PROJECT settings scope accepts no keys today. Project config lives only in the new config versions.

## Decisions (taken for this intake; confirm or edit before running)
1. **Contract lock (BE-GAP-09, plus a new row BE-GAP-12).** Every new operation is `x-phase: P2`, `SHARED_API`, with tenant and caller derived from the session. Each gets a catalog row, a desktop bridge method `shared.<operationId>` (status `SCHEMA_BASELINE_NOT_IMPLEMENTED`, like its siblings), examples, and bundle, `counts.json` and manifest updates.
   - **`getConfigVersion`:** `GET /projects/{projectId}/config-versions/current`.
     - **Access:** `project.read`. It also works on an archived project.
     - **Response:** 200 `config-version.json`, unchanged, plus the `ETag` header (relayed as the success-frame `etag`).
   - **`listBasisVersions`:** `GET /projects/{projectId}/basis-versions`.
     - **Access:** `project.read`. It also works on an archived project.
     - **Paging:** `cursor`, plus `limit` 1–100 with default 50. Newest `sequence` first.
     - **Response:** 200 with new `basis-version-list.json`, `{items, nextCursor}`, the same envelope as `reference-list.json` but without `snapshotToken`.
   - **`createBasisVersion`:** `POST /projects/{projectId}/basis-versions`.
     - **Request:** Idempotency-Key required, no If-Match. Body is the new `basis-version-create.json`.
     - **Access:** `member.write`.
     - **Response:** 201 `basis-version.json` plus `ETag`.
   - **New `basis-version.json`:**
     - `id`, `projectId` (uuid);
     - `sequence` (integer ≥ 1);
     - `state`: one of `IN_REVIEW`, `APPROVED_ACTIVE`, `SUPERSEDED`, `REJECTED`;
     - `sourceRevisionIds` (uuid array, 1–100, `uniqueItems`);
     - `assumptions` (string ≤ 4000, or null);
     - `effectiveDate` (date);
     - `createdBy` (uuid);
     - `createdAt` (date-time);
     - `revision` (integer ≥ 1);
     - `etag` (string, minLength 1).

     Every field is required, and `additionalProperties: false`.
   - **New `basis-version-create.json`:** `{sourceRevisionIds, assumptions?, effectiveDate}`, with the same constraints, and `additionalProperties: false`.
   - **Descriptions of the two existing operations,** text only with no schema change:
     - **`publishProjectConfig`:** If-Match is the etag from `getConfigVersion` or the previous publish, and `baseVersionId` is that version's `id`.
     - **`approveBasis`:** If-Match is the basis version etag, from a `listBasisVersions` item or the create response, and `revisionId` must equal the path `versionId`.
     - **Both:** a stale etag gives 409, and a missing If-Match gives 428.
   - **PRD ch.23:**
     - mark BE-GAP-09 **Đã chốt 2026-10-28** with this shape;
     - add row BE-GAP-12: the missing operation to propose a basis version, locked as `createBasisVersion`.
   - **Breaking changes:** none. Every change is additive, and `contract-baseline.json` is regenerated only if the contract checks require it.
2. **Config keys and defaults.** A new pure module `domain/project_config.py` holds a closed registry: key → (default, validator).
   - **The keys:**

     | Key | Value | Default |
     |---|---|---|
     | `rounding.length.decimals` | integer 0–6 | 0 |
     | `rounding.area.decimals` | integer 0–6 | 2 |
     | `rounding.volume.decimals` | integer 0–6 | 3 |
     | `rounding.mode` | `HALF_UP` or `HALF_EVEN` | `HALF_UP` |

   - **Tenant defaults** are these registry defaults for every tenant. Mark it with `shortcut: no per-tenant default editing yet, add a TENANT config layer when a tenant admin UI needs it`.
   - **A version's `values`:** every registry key, sorted by key. `origin` is `PROJECT_OVERRIDE` when the project overrides the key, otherwise `TENANT_DEFAULT`.
   - **`effectiveHash`:** `domain.settings.effective_hash` of that array, reused and not copied.
   - **Version rows store the full resolved `values` array.** A later change to a default never alters a published version.
3. **Storage.**
   - **Table `project_config_versions`:**
     - **Columns:** `tenant_id`, `project_id`, `id`, `sequence`, `values` jsonb, `effective_hash`, `reason`, `created_by`, `created_at`.
     - **Keys:** unique `(tenant_id, project_id, sequence)`. Composite foreign keys to the project and to the creator user (DATA-11).
     - **Append-only trigger:** UPDATE and DELETE raise, as `approval_records` does. The state is always `APPROVED`, and it is not stored.
   - **Every project always has a current version** (the highest `sequence`):
     - **The migration** backfills sequence 1 for every existing project, with defaults only, reason `initial` and `created_by` the project owner.
       - It **freezes** the default values and the canonical-JSON hash inline, and does not import app code.
       - A test asserts that the backfilled hash equals the domain function's hash.
     - **`create_project`** inserts sequence 1 with defaults in the same transaction.
     - **`clone_project`:**
       - with `copyConfig: true`, sequence 1 takes the source's current `PROJECT_OVERRIDE` entries, re-resolved against the current registry;
       - otherwise, defaults.
       - The source version is read after the locks clone already takes.
4. **`publishProjectConfig`.**
   - **Resolve the caller before `run_idempotent`,** in its own short transaction, as `testConnection` does after #345. Inside `execute`, never call `resolve_caller`, `provision_user` or `refresh_user_profile`.
   - **Lock phase (PY-9):** project `FOR UPDATE`, which serializes the sequence → caller membership → `lock_active_user`. A missing project, a missing or inactive membership, or an inactive user → 404.
   - **Decisions, from the locked state only, in this order:**
     1. no `project.manage` → 403;
     2. archived → 409 `PROJECT_ARCHIVED`;
     3. If-Match ≠ `make_etag("project-config", projectId, head.sequence)` → 409 `PRECONDITION_FAILED_STALE` with `details.currentSequence`;
     4. `baseVersionId` ≠ head `id` (including null) → 409 `CONFIG_BASE_MISMATCH`;
     5. body problems → one 422 listing every problem with a JSON pointer, never the value:
        - an unknown key;
        - a duplicate key;
        - type, range or enum;
        - any `unit` present, since no registry key takes a unit;
        - more than 100 entries;
        - a string that `looks_like_secret`;
        - a `reason` over 2000 characters;
     6. merge onto the head's overrides with `merge_values` semantics: a null value removes the override, so the key falls back to its default;
     7. the resulting `effectiveHash` equals the head's → 409 `CONFIG_UNCHANGED`.
   - **Effect:** insert `sequence + 1`, and audit `project.config.published` with the reason.
   - **Response:** 201 with the new version and its ETag. A replay with the same key returns the stored 201.
5. **`createBasisVersion` and `listBasisVersions`.**
   - **Table `basis_versions`:**
     - **Content columns,** which never change: `tenant_id`, `project_id`, `id`, `sequence`, `source_revision_ids` uuid[], `assumptions`, `effective_date`, `created_by`, `created_at`. A trigger rejects any UPDATE that changes one of them.
     - **Lifecycle columns:** `state`, `revision`, `updated_at`.
     - **Constraints:**
       - unique `(tenant_id, project_id, sequence)`;
       - a partial unique index on one `APPROVED_ACTIVE` per project;
       - composite foreign keys (DATA-11).
     - **ETag:** `make_etag("basis-version", id, revision)`.
   - **`createBasisVersion`:**
     - **Caller:** resolved before `run_idempotent`, as in decision 4.
     - **Lock phase:** project `FOR UPDATE` → caller membership → `lock_active_user` → the project's `APPROVED_ACTIVE` references whose `source_revision_id` is in the body, `FOR SHARE` in id order.
     - **Decisions:**
       1. no `member.write` → 403;
       2. archived → 409 `PROJECT_ARCHIVED`;
       3. any `sourceRevisionIds[i]` that is not the source revision of an `APPROVED_ACTIVE` reference of this project → 422 at `/sourceRevisionIds/<i>`;
       4. `assumptions` that `looks_like_secret` → 422.
     - **Effect:** insert `IN_REVIEW`, `revision` 1, `sequence = max + 1`, and audit `basis.created`.
   - **`listBasisVersions`:** keyset on `(sequence desc)`, with the existing cursor helper. A cursor from another project or a tampered cursor → the existing cursor error.
6. **`approveBasis`.** Follow `approve_reference` step for step.
   - **Caller:** resolved before `run_idempotent`.
   - **Lock phase:** project `FOR UPDATE` → basis row `FOR UPDATE` → caller membership → `lock_active_user`.
     - On APPROVE only, after that: the `APPROVED_ACTIVE` references of its source revisions `FOR SHARE` in id order, then the current `APPROVED_ACTIVE` basis `FOR UPDATE`.
     - A missing basis row → 404.
   - **Decisions:**
     1. no `technical.approve` → 403;
     2. the caller is `created_by` → 403 `FORBIDDEN` with `details.reason: "DUAL_CONTROL"`;
     3. archived → 409 `PROJECT_ARCHIVED`;
     4. If-Match stale → 409 `PRECONDITION_FAILED_STALE` with `details.currentRevision`;
     5. state ≠ `IN_REVIEW` → 409 `BASIS_STATE_INVALID` with `details.state`;
     6. `revisionId` ≠ `versionId` → 409 `BASIS_REVISION_MISMATCH`. A basis version is immutable, so it is its own revision.
     7. On APPROVE, any source revision no longer referenced by an `APPROVED_ACTIVE` reference → 409 `BASIS_SOURCE_NOT_ACTIVE` with `details.sourceRevisionIds`.
   - **Effect:**
     - **APPROVE:** the previous active basis becomes `SUPERSEDED` (with audit `basis.superseded`), and this one becomes `APPROVED_ACTIVE`.
     - **REJECT:** `REJECTED`, terminal; the note is the audit reason. A change needs a new version.
     - **Both:** bump `revision`, audit `basis.approved` or `basis.rejected`, and append an approval record.
   - **Approval records:** stored in a new append-only table `basis_approval_records`, the same shape and trigger as `approval_records`, with a foreign key to `basis_versions`. `approval_records` is left unchanged.
   - **Response:** 201 `approval-record.json`, with `resourceId` = the basis id, and the basis version's new ETag in the header.
   - **Downstream stale-marking:** nothing consumes a basis yet (calculations are P5), so no stale-marking and no new event type.
7. **Tests.**
   - **Real PostgreSQL**, as the reference approval tests use.
   - **`tests/contract_harness.py`** for every response.
   - **Concurrency, the PY-9 pattern:** `pg_blocking_pids`, an autocommit observer with a deadline, `lock_timeout` on the blocked side, and no sleeps. Cases:
     - two publishes on the same head: one wins, the other gets 409 stale;
     - a membership revoke held by connection B → 404, nothing written;
     - an approve racing a reference archive on one of its sources → 409 `BASIS_SOURCE_NOT_ACTIVE`, or a clean approve, never an active basis on an archived source;
     - two approvals of different versions: exactly one `APPROVED_ACTIVE` at the end.
   - **The R2-PROJECT-05 cases:**
     - **Positive** (TC2-PROJECT-05-P): publish against the base revision, then read the effective values and their provenance. Create basis B2, approve it, and B1 is `SUPERSEDED`.
     - **Negative** (TC2-PROJECT-05-N):
       - an UPDATE of a published config row in SQL is rejected by the trigger;
       - a stale base → 409, and the old version is unchanged.
     - **No lock-order regression:** while connection B holds the project row, a publish whose token differs from the stored profile is blocked. Its blocked pid holds no `users` row lock, the same assertion #345 used.

## Out of scope
- **Desktop:** the renderer project-settings page, main changes and bridge wiring beyond the contract entries. That is the next intake.
- **Config layers and limits:**
  - per-tenant config defaults and a TENANT config layer;
  - user or device preference layering;
  - the policy-cap rule (`POLICY_OVERRIDE_DENIED`).
- **Basis extras:**
  - `methodRefs` on a basis, because methods are P5;
  - downstream stale-marking and events for basis or config changes.
- **Reading old versions:** reading a specific old config version by id, and a config version list.

## Rules
- **One stack per issue:**
  - issue 1: contracts and PRD;
  - issues 2–4: `apps/backend`.
- **Issues:**
  1. **Contract lock** (decision 1). Do this first, alone. It covers the schemas, `openapi.yaml`, the catalog, `desktop-bridge.json`, examples, bundles, `counts.json`, the manifest, regenerated `packages/contracts` TS, `validate_package.py` passing, and the ch.23 rows.
  2. **Backend config versions** (decisions 2, 3, 4, and the config tests of decision 7). It covers the migration, the registry, `getConfigVersion`, `publishProjectConfig`, and creating sequence 1 in `create_project`/`clone_project`.
  3. **Backend basis create and list** (decision 5 and its tests). Its migration also creates `basis_approval_records`.
  4. **Backend `approveBasis`** (decision 6 and its tests).
- **Dependencies:**
  - issues 2–4 depend on issue 1;
  - issue 3 depends on issue 2, so the migrations stay in one chain;
  - issue 4 depends on issue 3.
