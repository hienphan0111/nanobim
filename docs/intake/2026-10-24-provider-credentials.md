# Intake brief: provider credential vault (BE-GAP-02, DEC2-08)

This brief scopes one intake. Issue bodies may cite it (it is committed on the feature branch) and must also cite the PRD and contracts named below.

## Goal
An `org.admin` stores a provider API key once with `putProviderCredential` and gets back an opaque `credentialRef`. The admin then attaches the ref to the TENANT settings scope with `saveSettings`.

Main already forwards `shared.putProviderCredential` (`apps/desktop/src/main/dispatcher.ts`). Today the backend has no such operation, and `saveSettings` rejects every non-empty `credentialRefs` (`domain/settings.py` `validate_save`).

`putProviderCredential` is `SCHEMA_BASELINE` in `docs/prd/contracts/operation-catalog.csv`. Its `openapi.yaml` description, the catalog row, `provider-credential-put.json` and `provider-credential-ref.json` are binding, and so is the `saveSettings` description ("Every credentialRefs entry must be a current ref issued by putProviderCredential to the caller's tenant; otherwise 422 CREDENTIAL_REF_INVALID"). Lock no new contract.

PRD:
- `18_Decisions_risks_migration.md` (DEC2-08: keys held as `credentialRefs`, never in `values`, the renderer, logs or exports);
- `23_Backend_Python_va_web_ve_sau.md` (row BE-GAP-02 and its acceptance test);
- `14_Security_settings_van_hanh.md` (secrets only in a server secret manager; the UI holds a reference);
- `02_PRD_vai_tro_va_quyen.md` (`org.admin` configures identity, policy and secrets).

## Decisions (taken for this intake; confirm or edit before running)
1. **Vault = encrypted rows in PostgreSQL.** There is no external secret manager yet.
   - **Table `provider_credentials`:**
     - `tenant_id`, `id` (uuid) and `provider_kind`;
     - `ciphertext` and `nonce` (bytea, nullable after deletion) and `key_id`;
     - `created_at`, `created_by` (composite FK to the tenant's user, DATA-11), `deleted_at`.
   - **Encryption:** AES-256-GCM from the installed `cryptography` package, with a fresh 96-bit nonce per row. The AAD is `tenant_id || id || provider_kind`, so a row copied to another tenant or kind fails to decrypt.
   - **Key:** the KEK comes from a new setting `NANOBIM_CREDENTIAL_KEK` (base64 of exactly 32 bytes) together with `NANOBIM_CREDENTIAL_KEK_ID` (default `k1`).
   - **KEK not configured:** the app still starts, and `putProviderCredential` returns 503 `DEPENDENCY_UNAVAILABLE` (retryable false). Existing tests and `deploy/` keep working without it.
   - **KEK rotation** is out of scope. `key_id` exists so a later rotation can find old rows.
   - **Decryption:** a repository method `reveal(tenant_id, credential_ref) -> (provider_kind, api_key)` exists for the future provider gateway. Only tests call it now.
2. **`credentialRef`** is `cred_<uuid4>`, as the openapi example shows. The uuid is the row `id`, random and unrelated to the key. A malformed ref is treated as unknown.
3. **`putProviderCredential`** (`org.admin` on the session tenant, Idempotency-Key, `Cache-Control: no-store`).
   - **Locking (PY-9):** lock the caller user (`lock_active_user`), then insert, then audit.
   - **Response:** 201 `provider-credential-ref.json`.
   - **Audit:** records `providerKind` and the ref, never the key.
   - **Idempotency without a key hash:** the request hash is computed over the body with `apiKey` replaced by `HMAC-SHA256(KEK, apiKey)`, so the idempotency table never holds the key or an unkeyed hash of it.
     - A replay with the same key and payload returns the stored ref, which contains no secret.
     - The same Idempotency-Key with a different payload returns 409, as today.
   - **Validation errors:** a 422 on `apiKey` (empty, or over 4096 characters) names the field path only. It never echoes the value.
4. **`saveSettings` accepts `credentialRefs` for the TENANT scope only.**
   - **Replacement:** the body's `credentialRefs` replaces the scope's set as a whole.
   - **Validity:** each ref must be a non-deleted credential of the caller's tenant, otherwise 422 `CREDENTIAL_REF_INVALID` with the field path `/credentialRefs/<i>`. A ref of another tenant gets the same code and body as an unknown one.
   - **One provider per tenant (DEC2-08):** at most one ref, and its `provider_kind` must equal the effective `provider.kind` value after the save. A mismatch is 422 `CREDENTIAL_REF_INVALID`.
   - **Other scopes:** unchanged. A non-empty `credentialRefs` is still 422.
   - **Deleting replaced refs:** a ref dropped from the set is deleted in the same transaction. Set `deleted_at` and null `ciphertext` and `nonce`. This is the "backend may delete the old secret" clause, and a deleted ref can never be attached again.
   - **Locking (PY-9):** the settings scope row, then the credential rows in `id` order, then the caller membership and user, then audit.
   - **Reads:** `getSettings` and the `saveSettings` response return the scope's current refs in `credentialRefs`, and nothing else about them.
5. **Messages:** `CREDENTIAL_REF_INVALID` gets a Vietnamese entry in `app/messages.py` (API-7).

## Rules
- Backend only (`apps/backend`). No desktop, contract or PRD edits.
- **Tests:**
  - Responses validate against the contract registry (PY-7).
  - Tests run on real PostgreSQL.
  - Concurrency tests (for example two `saveSettings` replacing refs) use `pg_blocking_pids`, deadlines and no sleeps.
- **Sentinel test (BE-GAP-02 acceptance):** a submitted API key never appears in any column of any table, in any response, header, log record, audit row, idempotency row or error body, and neither does its plain SHA-256. A sibling test proves that the scanner detects a planted key.
- **Suggested order:**
  1. Table, migration, crypto helpers, repository and settings.
  2. `putProviderCredential`.
  3. `saveSettings` and `getSettings` credentialRefs.
  4. Sentinel and concurrency tests.
