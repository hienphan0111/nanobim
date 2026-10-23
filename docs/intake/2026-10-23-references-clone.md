# Intake brief: backend references and cloneProject

This brief scopes one intake. Issue bodies may cite it (it is committed on the feature branch) and must also cite the PRD and contracts named below.

## Goal
The desktop project references page (`apps/desktop/src/renderer/pages/project-references*`) and the project clone action run against the real backend.

The operations are `listReferences`, `createReference`, `approveReference`, `archiveReference` and `cloneProject`. All are `SCHEMA_BASELINE` in `docs/prd/contracts/operation-catalog.csv`, and BE-GAP-04 (a per-item `etag` on `project-reference.json`) is already locked. Implement them exactly as `openapi.yaml` and the schemas define, and lock no new contract.

PRD: `07_Du_an_tai_lieu_cong_tac.md` (applied document set, references, clone), `02_PRD_vai_tro_va_quyen.md` (`technical.approve` is independent of `org.admin` and `project.manage`; `project.manage` covers create/archive), `04_Du_lieu_va_versioning.md` (immutability, ETag), `18_Decisions_risks_migration.md` (DEC2-05 dual control).

## Decisions (taken for this intake; confirm or edit before running)
1. **Reference lifecycle** follows the `project-reference.json` state enum: `DRAFT → IN_REVIEW → APPROVED_ACTIVE → SUPERSEDED`, and `ARCHIVED` from any non-archived state.
   - **`createReference`** (`member.write`, Idempotency-Key):
     - `sourceRevisionId` must be a READY source revision of the same tenant and project, with ownership enforced by composite foreign keys (DATA-11).
     - `code` is unique per project among non-archived references, and a duplicate gets a typed 409 through the constraint.
     - The new reference starts in `IN_REVIEW`. `DRAFT` is not produced, because there is no edit operation yet.
   - **`approveReference`** (`technical.approve`, Idempotency-Key, `If-Match`):
     - **Dual control (DEC2-05 style):** the approver must not be the reference's `ownerId` and must not be its creator. A violation gets 403 `FORBIDDEN`.
     - **APPROVE:** moves the reference to `APPROVED_ACTIVE`. If another reference with the same `code` is `APPROVED_ACTIVE`, it becomes `SUPERSEDED` in the same transaction.
     - **REJECT:** moves the reference back to `DRAFT`.
     - **Stale revision:** `revisionId` must equal the reference's current revision id, otherwise a typed 409.
     - **Record:** an `approval-record` row is written. It is append-only, and records are never edited.
   - **`archiveReference`** (`project.manage`, Idempotency-Key, `If-Match`) needs a `reason` and moves the reference to `ARCHIVED`.
   - **`listReferences`** (`project.read`) uses keyset paging on `(created_at, id)` (API-6). Each item carries `etag`.
   - **Every mutation:** lock, then decide (PY-9), with project, reference, then caller membership and user. Write audit and an `issue`-style event only if the event enum has one; it has none for references, so no event.
2. **`cloneProject`** (`project.manage` on the source project, plus `org.admin` because it creates a project like `createProject`; Idempotency-Key) runs **synchronously** and returns `201 project`. There is little to copy yet.
   - **The new project** has `newCode` / `newName`, the source's other descriptive fields, a fresh PROJECT settings scope, and the caller as its only active `PROJECT_MANAGER`. A duplicate code gets `PROJECT_CODE_CONFLICT`.
   - **`copyConfig`:** copies the source PROJECT settings values. Project config versions do not exist yet.
   - **`copyTemplates`:** no templates exist yet, so it copies nothing. Record that in the audit details. Do not reject it.
   - **Not copied:** members, issues, documents, references and audit (PRD 07).
   - **Locking:** lock the source project `FOR SHARE` while copying. An archived source can still be cloned.
3. **Messages:** new typed error codes get Vietnamese entries in `app/messages.py` (API-7).

## Rules
- Backend only (`apps/backend`). Responses validate against the contract registry (PY-7). Tests run on real PostgreSQL. Concurrency tests use `pg_blocking_pids`, deadlines and no sleeps.
- **Suggested order:**
  1. References table and repository, with the migration after the current head.
  2. `listReferences`.
  3. `createReference`.
  4. `approveReference`.
  5. `archiveReference`.
  6. `cloneProject`.
