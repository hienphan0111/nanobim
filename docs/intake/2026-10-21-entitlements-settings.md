# Intake brief: entitlements (interim DEC2-18) and settings scopes (BE-GAP-01)

This brief scopes one intake. Issue bodies may cite it (it is committed on the feature branch) and must also cite the PRD chapters and contracts named below.

## Decisions taken by the user (2026-10-21)
1. **DEC2-18 interim.** Every tenant is `ACTIVE` until the commercial license model closes. There is no seat counting, so `NO_SEAT` is never produced yet.
   - `modules` comes from backend config.
   - `licenseToken` is a compact JWS (ES256) signed by the backend, with claims `tid`, `state`, `modules` (enabled ids), `iat` and `exp`, where `exp = checkedAt + 14 days`.
   - `interim` is `true`. When DEC2-18 closes, the model changes and the contract stays.
   - The desktop already drops `licenseToken` before the bridge (`apps/desktop/src/main/dispatcher.ts:99`), and verifying it in main is out of scope.
2. **BE-GAP-01.**
   - `entitlement-policy.json` gains required `settingsScopeIds: {user: uuid, tenant: uuid}`, and main copies it into `desktop-bootstrap.json` as optional `settingsScopeIds`, present only when `SIGNED_IN`.
   - `project.json` gains required `settingsScopeId: uuid`.
   - The DEVICE scope stays open until device enrollment. No new operation is added.

PRD: `14_Security_settings_van_hanh.md` (settings pages, entitlement section 42–44), `18_Decisions_risks_migration.md` (DEC2-18), `23_Backend_Python_va_web_ve_sau.md` (BE-GAP-01 row), `22_Electron_desktop_va_IPC.md` (bootstrap, main-only token).

## Issue 1: contract lock (do this first, alone)
Contract changes go in one PR. Change these together:
- **Schemas:**
  - `docs/prd/contracts/schemas/entitlement-policy.json`: add `settingsScopeIds`, and update the `licenseToken` description to the JWS format above.
  - `project.json`: add `settingsScopeId`.
  - `desktop-bootstrap.json`: add optional `settingsScopeIds`.
- **Derived contract files:** the matching examples, the bundled files, `desktop-bridge.json` (the bridge summary of getEntitlements also carries `settingsScopeIds`), `counts.json`, `manifest.json` hashes and `validate_package.py`.
- **Generated code:** regenerated `packages/contracts` TS, and regenerated `contract-baseline.json`.
- **PRD:**
  - ch.23: BE-GAP-01 is marked locked, with today's date.
  - ch.18: a DEC2-18 line saying that the interim defaults above are in force and DEC2-18 stays OPEN for the commercial model.

The compatibility test from #215 must report these as non-breaking. They are response-side additions and one optional bridge field. If it does not, stop and say so.

## Issue 2: backend settings scopes
- **Table:** `settings_scopes (id uuid pk, tenant_id, kind USER|TENANT|PROJECT, owner_id uuid)`, unique `(tenant_id, kind, owner_id)`, with a composite foreign key to the tenant.
  - The row is created idempotently: the USER and TENANT rows on first use, and the PROJECT row in the `createProject` transaction.
  - Existing projects are backfilled in the migration.
  - Use the next free migration after the branch head.
- **`getSettings` / `saveSettings`** on `/settings/{scopeId}`:
  - **Authorization:**
    - USER scope: owner only.
    - TENANT scope: any active user of the tenant reads, and `org.admin` writes.
    - PROJECT scope: `project.read` reads, and `project.manage` writes.
    - Any other scope id gets 404, so its existence is hidden.
  - **Writes:** `saveSettings` takes `If-Match` (scope revision) and Idempotency-Key, and writes audit. It uses the lock-and-recheck pattern from `manageMembers`.
  - **Values:** keys come from the settings pages in PRD 14. An unknown key or a secret-looking value gets a typed 422, and credentials are never stored. `credentialRefs` is always `[]` until BE-GAP-02. `effectiveHash` is the sha256 of the canonical effective values.
- **Out of scope:** `testConnection` and provider credentials.

## Issue 3: backend getEntitlements (interim)
- **Response:** `GET /me/entitlements` is authenticated only, with no project scope. It returns:
  - `state: ACTIVE`;
  - `modules`, built from `NANOBIM_LICENSE_MODULES` (comma-separated ids, all enabled);
  - `checkedAt` and `exp`;
  - `interim: true`;
  - `settingsScopeIds` from issue 2's rows;
  - the signed `licenseToken`.
- **Signing key:** `NANOBIM_LICENSE_SIGNING_KEY_FILE` is a PEM P-256 private key. The dev compose mounts a generated dev key, and `deploy/dev-certs.*` or a small script creates it. Without the key, the backend fails at startup in non-test mode.
- **Tests:** the response validates against the contract, and the token verifies with the public key and carries the claims above.

## Issue 4: backend project responses carry settingsScopeId
`listProjects`, `getProject`, `createProject`, `updateProject` and `archiveProject` responses include `settingsScopeId`, taken from issue 2's PROJECT row. The contract tests (PY-7) pass.

## Issue 5: desktop main forwards settingsScopeIds into bootstrap
- **Main:** after a successful `getEntitlements`, main keeps `settingsScopeIds` with the session and includes it in `desktop.bootstrap` while `SIGNED_IN`. It is cleared on sign-out or account change.
- **Renderer:** the renderer reads it from bootstrap and never guesses it.
- **Out of scope:** settings pages; they come in a later client intake.

## Rules
- One stack per issue: issue 1 contracts and PRD, issues 2–4 `apps/backend` (+ `deploy/`), issue 5 `apps/desktop`.
- Issues 2–5 depend on issue 1. Issue 4 depends on issue 2. Issue 3 depends on issue 2.
