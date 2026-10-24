# Intake brief: backend device enrollment and credentials (DEC2-20)

This brief scopes one intake. Issue bodies may cite it (it is committed on the feature branch) and must also cite the PRD and contracts named below.

## Goal
The backend serves `enrollDevice`, `rotateDeviceCredential`, `revokeDevice` and `listDevices`, and verifies the device credential they issue. The desktop device list page (`apps/desktop/src/renderer/pages/device-list*`, which main already forwards as `shared.listDevices`) then runs against the real backend, and main issue #126 has a backend to call.

All four operations are `SCHEMA_BASELINE` in `docs/prd/contracts/operation-catalog.csv`, whose auth and precondition columns are binding. The schemas are `device-enroll-request.json`, `device-credential.json`, `device-credential-metadata.json`, `device.json` and `device-list.json`. Implement them exactly as `openapi.yaml`, the catalog and the schemas define, and lock no new contract.

PRD: `22_Electron_desktop_va_IPC.md` (section "Device enrollment và credential của agent (DEC2-20)"), `02_PRD_vai_tro_va_quyen.md` (`org.admin` may revoke other users' devices; `model.read` needs device ACTIVE and current membership), `14_Security_settings_van_hanh.md` (secrets never in logs, exports or responses other than the one that issues them), `18_Decisions_risks_migration.md` (DEC2-20).

## Decisions (taken for this intake; confirm or edit before running)
1. **Credential format.**
   - The credential is an opaque random token: at least 256 bits from `secrets`, base64url-encoded.
   - Only its SHA-256 is stored, as a unique column. The plaintext token never reaches the database, the idempotency record, audit, events or logs.
   - The TTL is 30 days, set by a backend setting.
   - `credentialMetadata`: `audience` is `mach-agent`, `scope` is `device:<deviceId>`, `capabilities` is `["model.read"]`, and `expiresAt` is the expiry.
   - A device has exactly one valid credential at a time. Rotation and re-enrollment replace the hash, so the old token stops working in the same transaction.
2. **Idempotency for secret-bearing responses (`enrollDevice`, `rotateDeviceCredential`).**
   - The stored response keeps `device` and `credentialMetadata` but never `credential.token`.
   - **Replay:** the same key and payload mint a new token and replace the hash under the device row lock. The response is the same device with the new token and metadata, so a client that lost the first response still ends with the single working credential.
   - A different payload under the same key gets 409, as today.
   - This is the only deviation from replaying the stored body verbatim. Implement it in the device use case, without changing the shared idempotency module's behaviour for other operations.
3. **Status.**
   - `REVOKED` is stored and terminal.
   - `EXPIRED` is derived: a device whose credential `expiresAt` has passed reads as `EXPIRED` in every response and in the `status` filter (SQL predicate, not a post-filter).
   - `lastSeen` is set on enroll, rotate and every request the device credential authenticates.
4. **`enrollDevice`** (user access token, Idempotency-Key). Tenant and user come from the session, and the user must be ACTIVE.
   - **Unknown `deviceId`:** create the device ACTIVE with a new credential, then return 201.
   - **Same user, `deviceId` ACTIVE or EXPIRED:** re-enroll. Update hostname, osBuild, agentBuildHash and adapterLanes, issue a new credential, and return 201.
   - **`deviceId` REVOKED:** 409 `DEVICE_REVOKED`. A revoked id is never re-enrolled.
   - **`deviceId` owned by another user or tenant:** 409 `DEVICE_ID_CONFLICT`. The response does not say whose it is.
5. **`rotateDeviceCredential`** (Idempotency-Key).
   - **Authentication:** `Authorization: Bearer <current device credential>`, not a user token. A user access token gets 401.
   - **Credential checks:** the credential's device must equal the path `deviceId`, otherwise 403.
   - **Device checks:** the device must be ACTIVE and not expired. EXPIRED gets 409 `DEVICE_EXPIRED` (re-enroll instead). REVOKED gets 401, because the backend rejects the credential.
   - **Owner checks:** the owning user must be ACTIVE.
   - **Success:** returns 200 with a new credential.
6. **`revokeDevice`** (user access token, Idempotency-Key).
   - **Who may revoke:** the owner, or `org.admin` of the same tenant, evaluated on locked rows. Another tenant's device gets 404, and a non-owner without `org.admin` gets 403.
   - **Effect:** sets REVOKED and clears the credential hash. Revoking an already REVOKED device returns 200 with no new audit row.
7. **`listDevices`** (user access token).
   - **Scope:** without `userId`, the caller's own devices. With a `userId` other than the caller, `org.admin` is required, otherwise 403. Another tenant's `userId` returns an empty list.
   - **Paging:** keyset on `(enrolled_at, device_id)`, with the cursor bound to caller and filters (API-6). A bad cursor gets 422 `CURSOR_INVALID`, as in the other list operations.
8. **Device-credential authentication.**
   - **A reusable dependency** (alongside `current_principal` in `api/auth.py`) authenticates a device credential, so later agent endpoints (`model.read` scope device) reuse it.
   - **Verification:** look up the token by the SHA-256 of the presented value. Reject an unknown, expired or revoked credential with 401, and reject an inactive owning user.
   - **Users:** user-token routes never accept a device credential, and the device dependency never accepts a user token.
   - **Not in scope:** project membership for `model.read`. No project-scoped device route exists yet.
9. **Data and locking.**
   - **Table:** a `devices` table with `tenant_id`, `user_id`, a composite FK to the tenant's user (DATA-11), `adapter_lanes`, the credential hash, its expiry, `enrolled_at`, `last_seen` and `revoked_at`.
   - **Migration:** after the current head.
   - **Locking (PY-9):** the device row, then the caller's user, then audit. Nothing here is project-scoped, so there is no project lock.
   - **Audit:** enroll, re-enroll, rotate and revoke each write an audit row with the device id and no credential material.
10. **Messages.** New typed error codes (`DEVICE_REVOKED`, `DEVICE_ID_CONFLICT`, `DEVICE_EXPIRED`) get Vietnamese entries in `app/messages.py` (API-7).

## Rules
- Backend only (`apps/backend`). Desktop main enrollment and vault storage stay in #126, and the revoke button in #172; do not touch them.
- **Contract and tests:**
  - Responses validate against the contract registry (PY-7).
  - Tests run on real PostgreSQL.
  - Concurrency tests (for example rotate against revoke) use `pg_blocking_pids`, deadlines and no sleeps.
- **Sentinel test:** a minted token never appears in the database (any column of any table), audit, the idempotency table, logs, or any response other than the one that issued it.
- **Suggested order:**
  1. `devices` table, migration and repository.
  2. `enrollDevice`, including the idempotency replay rule.
  3. Device-credential dependency and `rotateDeviceCredential`.
  4. `revokeDevice`.
  5. `listDevices`.
