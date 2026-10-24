# Intake brief: desktop Provider settings page (R2-SETTINGS-01, DEC2-08)

This brief scopes one intake. Issue bodies may cite it (it is committed on the feature branch) and must also cite the PRD and contracts named below.

## Goal
An `org.admin` configures the tenant's AI provider in the desktop **app-settings** route. The admin sets the kind, base URL, default model, egress and budgets, stores the API key once, and sees only a "key stored" indicator afterwards.

The backend is done: `getSettings`, `saveSettings` with TENANT `credentialRefs`, and `putProviderCredential`. Two pieces are missing:
- **Main** does not forward `shared.putProviderCredential`. It is absent from `apps/desktop/src/main/dispatcher.ts`, although `desktop-bridge.json` defines it. A note on the f53 brief's wording: it said main already forwards this method. It does not.
- **The renderer** has no provider page. `app-settings` (`apps/desktop/src/renderer/pages/registry.tsx`) shows only the license status and the device list.

The bridge entries `shared.getSettings`, `shared.saveSettings` and `shared.putProviderCredential` (payload `provider-credential-put.json`, result `provider-credential-ref.json`) are binding. The tenant scope id comes from `desktop.bootstrap` `settingsScopeIds.tenant` (BE-GAP-01). The keys and their validation are those of `apps/backend/src/nanobim_backend/domain/settings.py` `_TENANT_KEYS`:
- `provider.kind`
- `provider.baseUrl`
- `provider.model.default`
- `provider.egress.projectDocuments`
- `provider.budget.monthlyTokens`
- `provider.budget.monthlyCostUsd`

Lock no new contract.

PRD:
- `14_Security_settings_van_hanh.md` (the Provider row of "Bảy trang cài đặt"; drafts; secrets only as reference or masked indicator, never in localStorage, HTML, logs, exports or URLs);
- `19_Requirements.md` R2-SETTINGS-01;
- `18_Decisions_risks_migration.md` DEC2-08;
- `22_Electron_desktop_va_IPC.md` (main-only secrets, enum operation allowlist).

## Decisions (taken for this intake; confirm or edit before running)
1. **Main forwards `shared.putProviderCredential`** like the other mutations: it is added to the forwarded list, signed-in only.
   - **The intent record never holds the key or an unkeyed hash of it.** The persisted intent record (`file-intent-store`) stores `payloadHash = sha256(canonical payload)`, and here that payload contains `apiKey`.
     - **Hash input:** for this method only, `apiKey` is replaced by `HMAC-SHA256(k, apiKey)`, where `k` is 32 random bytes generated once per main process and held only in memory.
     - **Consequence:** a retry in the same process matches. After a restart the same intent id conflicts with 409, which is acceptable because renderer sessions do not survive a restart.
     - **Placement:** put this in one place that the forwarder or `resolveIntent` call site uses. Do not change hashing for other methods.
   - **No logging:** main never logs the payload, the request body or a backend error body of this method.
2. **Provider section in `app-settings`.** It is a new section rendered above the license status, shown only when `SIGNED_IN` and `settingsScopeIds.tenant` exist.
   - **Load:** `shared.getSettings({scopeId: tenant})`. Keep `revision`/ETag, `values` and `credentialRefs`.
   - **Fields:**

     | Field | Input |
     | --- | --- |
     | `provider.kind` | select: `anthropic`, `openai`, `openai_compatible` |
     | `provider.baseUrl` | text; required and shown only for `openai_compatible`, otherwise omitted on save |
     | `provider.model.default` | text |
     | `provider.egress.projectDocuments` | checkbox, default off |
     | `provider.budget.monthlyTokens` | number |
     | `provider.budget.monthlyCostUsd` | number |

   - **Draft:** edits are a draft. **Save** and **Revert** are enabled only when dirty. Revert restores the last loaded values.
   - **Leaving the route:** unsaved changes prompt like the other pages' dirty guard, if one exists. If none exists, the draft is simply discarded on unmount. Do not invent a new guard.
3. **API key field.**
   - **The input:** a password input with `autocomplete="off"` and `spellcheck=false`, never pre-filled.
   - **Key status:** "Đã lưu API key" when `credentialRefs` is non-empty, otherwise "Chưa có API key".
   - **On Save with a key typed:**
     1. Call `shared.putProviderCredential({providerKind: <draft kind>, apiKey})` (fresh intent).
     2. On success, call `shared.saveSettings` with the draft values and `credentialRefs: [newRef]` in one request with `If-Match`.
   - **On Save without a key:** `credentialRefs` keeps the current refs. If the kind changed and the current ref is of the old kind, the backend returns 422 `CREDENTIAL_REF_INVALID`. Show it as "Đổi loại provider cần nhập API key mới".
   - **Clearing:** the key is cleared from component state right after `putProviderCredential` returns, on success and on failure alike. It is never written to `localStorage`/`sessionStorage`, URL, logs, error text or test snapshots.
   - **Lost ref:** if `saveSettings` then fails, the stored-but-unattached ref is simply abandoned. The backend tolerates orphan refs, and the next save mints a new one.
4. **Errors** (typed, Vietnamese text in the page message file):
   - **403** (not `org.admin`): "Cần quyền quản trị tổ chức để thay đổi provider", with the form kept as is.
   - **409 stale:** reload the settings and show "Cài đặt đã thay đổi, đã tải lại".
   - **422 `VALIDATION_FAILED`:** map `fieldErrors` paths `/values/<i>/value` to the field of that key.
   - **422 `CREDENTIAL_REF_INVALID`:** as decision 3.
   - **503 from `putProviderCredential`:** "Máy chủ chưa cấu hình kho khóa".
   - **Offline:** use the existing `offlineDecision` pattern.
5. **Connection test:** a "Kiểm tra kết nối" button is rendered **disabled** with the reason "Kiểm tra provider mở ở giai đoạn P4" (openapi gates the provider test to P4). It never calls `shared.testConnection`.
6. **Accessibility and messages:** follow the existing settings and device-list pages, with labelled inputs and errors linked through `aria-describedby`. Vietnamese strings go in a new `provider-settings-messages.ts`.

## Rules
- Desktop only (`apps/desktop`, plus `packages/bridge-core` only if decision 1's hashing needs a hook there). No backend, contract or PRD edits.
- **Tests (vitest):**
  - main forwards the method only when signed in;
  - the intent record and every log line hold neither the key nor `sha256` of any payload containing it (sentinel);
  - each Save path, error mapping and Revert;
  - the key input is empty after submit;
  - no `localStorage` writes.
- **Suggested order:**
  1. Main forwarding with key-safe intent hashing.
  2. Provider section with load, draft, Save/Revert and errors.
  3. The key flow (put, then save) and its sentinel tests.
