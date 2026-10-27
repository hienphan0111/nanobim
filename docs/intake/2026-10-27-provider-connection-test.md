# Intake brief: provider `testConnection` on the backend and the desktop test button (DEC2-08, R2-SETTINGS-01)

This brief scopes one intake. Issue bodies may cite it (it is committed on the feature branch) and must also cite the PRD and contracts named below.

## Goal
An `org.admin` presses "Kiểm tra kết nối" on the desktop provider settings page. The backend then sends one synthetic request to the tenant's configured AI provider (`anthropic`, `openai` or `openai_compatible`), using the stored API key, and returns `READY` or a typed `FAILED`. The key never leaves the backend.

Contracts, binding and implemented exactly as written, with no new contract locked:
- `openapi.yaml` `POST /settings/{scopeId}/connection-tests` (`testConnection`, Idempotency-Key required);
- the `operation-catalog.csv` row `testConnection`, P2;
- schemas `connection-test-request.json`, `connection-test-result.json`, `settings.json` (`effectiveHash`, `credentialRefs`) and `error.json`.

Main already forwards `shared.testConnection`. The renderer button exists but is disabled with `testConnectionDisabled`.

PRD:
- `18_Decisions_risks_migration.md` DEC2-08:
  - the provider gateway in the backend holds the key as `credentialRefs`; the desktop never calls the provider;
  - egress goes only to the configured endpoint;
  - `testConnection` kind `PROVIDER` uses a synthetic prompt only.
- `11_Knowledge_AI.md`: "Settings test kiểm configHash và endpoint; test provider chỉ dùng synthetic prompt không gửi tài liệu project".
- `14_Security_settings_van_hanh.md`:
  - "Test pin configHash, sửa endpoint/model/credential invalidate test";
  - secrets never in HTML, logs, exports or URLs.
- `19_Requirements.md` § R2-SETTINGS-01: changing the endpoint or model makes the old test result stale.
- `23_Backend_Python_va_web_ve_sau.md`: the AI settings keys (`provider.kind`, `provider.baseUrl`, `provider.model.default`, ...), and the client conventions (Idempotency-Key per intent, 4xx ends the intent).

What exists:
- **Settings:** `app/settings.py` (`authorize_scope`, `_check_access`, `load_credential_refs`), and `domain/settings.py` (`effective_hash`, the `provider.*` validators; `provider.baseUrl` is https-only).
- **Credentials:** `uow.provider_credentials` (`attached`, `lock_many`, `reveal(tenant, ref) -> (provider_kind, api_key)`). The cipher is optional: without `NANOBIM_CREDENTIAL_KEK`, `putProviderCredential` answers 503 `DEPENDENCY_UNAVAILABLE`.
- **Infrastructure:** `app/idempotency.run_idempotent`, the audit repo, and `httpx` (already a dependency).

## Decisions (taken for this intake; confirm or edit before running)
1. **Request semantics.**
   - **Saved settings only:** the test covers the **saved** settings of the scope. The request carries no draft values, so the desktop tests only when the form has no unsaved changes (decision 6).
   - **`configHash`:** must equal the scope's current `effectiveHash`. Otherwise the test gets 409 `CONFIG_HASH_MISMATCH`, which is not retryable. `testedConfigHash` in the result echoes it.
   - **`profileId`:** for kind `PROVIDER`, the profile is the TENANT settings scope itself, so `profileId` must equal `scopeId` and the scope kind must be `TENANT`. Otherwise the test gets 422 `PROFILE_NOT_FOUND`.
   - **Other kinds:** `MCP` and `LOCAL_WORKER` are not served by the backend. They get 200 `{state: "CAPABILITY_NOT_ENABLED", capabilities: []}` with no network call.
   - **`syntheticOnly`:** always `"REQUIRED"`; the schema enforces it.
2. **Authorization and locking (PY-9).** Everything below happens inside the `run_idempotent` execute:
   - **Access:** the scope's write access, the same as `saveSettings`. A TENANT scope needs `org.admin`; the USER/PROJECT rules apply unchanged.
   - **Lock order:** settings scope row FOR SHARE → the attached credential rows (`lock_many`, FOR SHARE) → caller user (`lock_active_user`) → reveal. An inactive caller gets 404, like the other settings mutations.
   - **The probe runs inside the same execute.** It is a bounded read-only side effect, so it needs no outbox; a duplicate request with the same key waits on the idempotency reservation. Its hard deadline is **10 s**, below the reservation's 10 s lock timeout plus the duplicate retry. A concurrent `saveSettings` waits for at most that long.
3. **What is probed.** The values come from the saved settings: `provider.kind`, `provider.model.default`, and `provider.baseUrl` (optional for `anthropic`/`openai`, required for `openai_compatible`).
   - **Not configured:** a missing kind or model, a missing base URL for `openai_compatible`, or no attached credential ref whose `provider_kind` equals `provider.kind` → 200 `FAILED`, error `PROVIDER_NOT_CONFIGURED`.
   - **Ambiguous:** more than one matching ref → `FAILED`, error `PROVIDER_CREDENTIAL_AMBIGUOUS`.
   - **No cipher:** the credential cipher is not configured → 503 `DEPENDENCY_UNAVAILABLE`, as `putProviderCredential` does.
   - **The request is fixed.** The synthetic prompt is the constant `SYNTHETIC_PROMPT = "Reply with the single word OK."`, with no system prompt, no tools and no project data:
     - **`anthropic`:** `POST {base or https://api.anthropic.com}/v1/messages` with headers `x-api-key` and `anthropic-version: 2023-06-01`. Body `{model, max_tokens: 16, messages: [{role: "user", content: SYNTHETIC_PROMPT}]}`.
     - **`openai`:** `POST {base or https://api.openai.com/v1}/chat/completions` with `Authorization: Bearer`. Body `{model, max_completion_tokens: 16, messages: [...]}`.
     - **`openai_compatible`:** `POST {provider.baseUrl}/chat/completions` with `Authorization: Bearer`. Body `{model, max_tokens: 16, messages: [...]}`.
   - **Egress:**
     - only that one URL;
     - https only;
     - `follow_redirects=False`;
     - TLS verification on;
     - the response body is read up to 64 KiB, and **only the status code is used**; the body is never parsed into the result, logged or stored;
     - a host that is an IP literal in a link-local range (`169.254.0.0/16`, `fe80::/10`) is refused before connecting and maps to `PROVIDER_UNREACHABLE`. DNS-level pinning is out of scope.
4. **Result mapping** (always 200 with `connection-test-result`, `checkedAt` = now):

   | Probe outcome | `state` | `error.code` | `retryable` |
   |---|---|---|---|
   | 2xx | `READY` | — (no `error`) | — |
   | 401, 403 | `FAILED` | `PROVIDER_AUTH_FAILED` | false |
   | 404 | `FAILED` | `PROVIDER_MODEL_NOT_FOUND` | false |
   | 429 | `FAILED` | `PROVIDER_RATE_LIMITED` | true |
   | 3xx, other 4xx | `FAILED` | `PROVIDER_REJECTED`, `details: {httpStatus}` | false |
   | 5xx, timeout, connect/TLS error, refused host | `FAILED` | `PROVIDER_UNREACHABLE` | true |

   - **`capabilities`:** `["provider.chat"]` on `READY`, otherwise `[]`.
   - **`error`:** uses the existing `error_body` shape with the request's correlation id. The message is a fixed English sentence per code, never provider text.
5. **Secrets and records.**
   - **Where the API key may exist:** only in the decrypted string handed to the probe. It never reaches the result, error, logs, audit, idempotency record or exception messages; a port exception is re-raised without its cause text.
   - **Audit:** one `settings.connection_test` entry with `{scopeId, kind, state, errorCode}`. Nothing about the provider base URL or model goes beyond what `getSettings` already returns.
   - **Idempotency:** the stored record is the 200 result, so a replay returns it without probing again.
   - **Sentinel test:** a key `sk-sentinel-<uuid>` sent through every outcome row of decision 4. Assert the key is absent from logs at DEBUG, from every DB column (`tests/leak_scan.py`) and from every response body. Positive control included.
6. **Desktop renderer** (`apps/desktop/src/renderer/pages/provider-settings*`):
   - **Enabling the button:** enable it under the same conditions as the Save button (online, not saving, settings loaded) **and** only when the form has no unsaved changes. Otherwise it stays disabled with a reason ("lưu thay đổi trước khi kiểm tra", offline). Replace the P4 message. The page has no admin gating today, so a 403 shows a Vietnamese "chỉ quản trị tổ chức" message instead.
   - **The call:** `shared.testConnection` with `path.scopeId` = the tenant scope id and body `{configHash: <loaded effectiveHash>, profileId: <same scope id>, kind: "PROVIDER", syntheticOnly: "REQUIRED"}`.
   - **Display:**
     - the `state`;
     - a Vietnamese message per error code: the six codes above, plus `CONFIG_HASH_MISMATCH` ("cấu hình đã đổi, tải lại") and offline/403;
     - the `checkedAt` time.
   - **Staleness:** the shown result is cleared (marked stale) when the loaded `effectiveHash` or `credentialRefs` change, or when any provider field is edited (R2-SETTINGS-01).
   - **Tests:** the controller and page tests use the existing fake bridge.

## Out of scope
- Provider gateway use beyond the test (chat, budgets), failover, and model listing.
- `MCP`/`LOCAL_WORKER` probes; the agent will serve the local worker test later.
- Persisting the last test result server-side.
- DNS rebinding protection.
- Desktop main changes: forwarding already exists.

## Rules
- **One stack per issue:**
  - backend `apps/backend`;
  - renderer `apps/desktop/src/renderer`.
- **Backend tests:**
  - The probe adapter is tested with `httpx.MockTransport`, so tests make no real network call.
  - The use-case tests use a fake `ProviderProbe` port, real PostgreSQL where the settings tests use it, and `tests/contract_harness.py` for every response.
- **Suggested order:**
  1. Backend: the `ProviderProbe` port and the httpx adapter (decisions 3 and 4, mapping table, egress rules).
  2. Backend: the `testConnection` use case and route (decisions 1, 2, 4, 5).
  3. Backend: the sentinel test across all outcomes (decision 5).
  4. Renderer: the test button, result display and staleness (decision 6).
