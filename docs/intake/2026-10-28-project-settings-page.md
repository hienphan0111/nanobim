# Intake brief: desktop project-settings page for versioned config and basis (R2-PROJECT-05, PRD 01 `project-settings`)

This brief scopes one intake. Issue bodies may cite it (it is committed on the feature branch) and must also cite the PRD and contracts named below.

## Goal
On the desktop, a member opens **Cấu hình dự án** (route `project-settings`) for the current project. The page:
- shows the current effective config, with the source of each value (tenant default or project override);
- lets a `project.manage` member publish a new version;
- lists basis versions, lets a member propose one from the project's approved references, and lets a `technical.approve` member who did not propose it approve or reject it.

**Prerequisite: PR #356 (feature f61) must be merged first.** It adds the contracts and the backend for every operation below, on branch `feature/config-basis`, and none of it is on `main` until it merges. Each issue therefore depends on that PR. Read the contracts from that branch if `main` does not have them yet.

Contracts, binding as written (from #352):
- **Bridge methods** (`desktop-bridge.json`, `packages/contracts/src/generated/bridge-registry.ts`):
  - `shared.getConfigVersion`: `GET /projects/{projectId}/config-versions/current`, returning `config-version.json` and the success-frame `etag`;
  - `shared.publishProjectConfig`: `config-publish.json`, If-Match;
  - `shared.listBasisVersions`: `basis-version-list.json`, keyset; each item has its own `etag`;
  - `shared.createBasisVersion`: `basis-version-create.json` → `basis-version.json`;
  - `shared.approveBasis`: `approval-decision.json` → `approval-record.json`, If-Match.
- **The source revisions** a basis can use come from `shared.listReferences` with `status=APPROVED_ACTIVE` (each item's `sourceRevisionId`).

Backend behaviour (f61, `apps/backend/src/nanobim_backend/app/project_config.py`, `app/basis.py`, intake brief `docs/intake/2026-10-28-config-basis.md`):
- **Config keys:** `rounding.length.decimals`, `rounding.area.decimals`, `rounding.volume.decimals` (integers 0–6), and `rounding.mode` (`HALF_UP`, `HALF_EVEN`).
- **Publish semantics:**
  - a publish is a **patch** on the current overrides; a `null` value removes an override;
  - publishing needs `project.manage`.
- **Basis rules:**
  - creating a basis needs `member.write`;
  - approving needs `technical.approve`, and the creator cannot decide (403 `FORBIDDEN`, `details.reason: "DUAL_CONTROL"`);
  - `approveBasis` takes `revisionId` = the path `versionId`.
- **Error codes:** `PRECONDITION_FAILED_STALE`, `CONFIG_BASE_MISMATCH`, `CONFIG_UNCHANGED`, `PROJECT_ARCHIVED`, `BASIS_STATE_INVALID`, `BASIS_REVISION_MISMATCH`, `BASIS_SOURCE_NOT_ACTIVE`, and `VALIDATION_FAILED` with field pointers.

PRD:
- **`01_UI_baseline_va_pham_vi.md`:** the `project-settings` row: "Versioned effective project policy, design mode và basis".
- **`19_Requirements.md` § R2-PROJECT-05:** "hiển thị effective values và nguồn".
- **`04_Du_lieu_va_versioning.md`:** `ProjectConfigVersion` and `ProjectBasisVersion`.
- **`02_PRD_vai_tro_va_quyen.md`:** `technical.approve`, independent of admin.
- **`22_Electron_desktop_va_IPC.md`:** main owns `Idempotency-Key`, and the renderer passes `intentId`.

What exists:
- **Routing:** `packages/app-routes` already has route id `project-settings`, but `apps/desktop/src/renderer/pages/registry.tsx` registers no page for it, so it shows the placeholder.
- **Forwarding in main:** `apps/desktop/src/main/dispatcher.ts` forwards `shared.publishProjectConfig` and `shared.approveBasis` (`FORWARDED_MUTATIONS`), but not `getConfigVersion`, `listBasisVersions` or `createBasisVersion`.
- **Renderer patterns to copy:**
  - **Captured ETag, intent, and 409/428 handling:** `document-revision-controller.ts`;
  - **Keyset lists:** `keyset-list.ts` and `project-references-controller.ts`;
  - **The current project and its "select a project" hint:** `ProjectDocumentsPage` in `project-documents.tsx`;
  - **A 403 message instead of capability gating:** `provider-settings*`;
  - **Offline:** `offlineDecision`, the network status.
- **Dev mock:** `apps/desktop/dev/mock-bridge.ts` and `dev/fixtures.ts`.

## Decisions (taken for this intake; confirm or edit before running)
1. **Main forwards the three new methods.**
   - **Reads:** add `shared.getConfigVersion` and `shared.listBasisVersions` to `FORWARDED_METHODS`.
   - **Mutation:** add `shared.createBasisVersion` to `FORWARDED_MUTATIONS`.
   - **Header handling:** main relays the `ETag` response header as the success-frame `etag`, as it already does for every forwarded method. Nothing else changes in main.
   - **Bridge status:** the `desktop-bridge.json` statuses stay as they are.
2. **The page and its layout.** Register `project-settings` → `ProjectSettingsPage` in `registry.tsx`. Without a current project it shows the same "chọn dự án" hint as the documents page. The page has two sections:
   - **"Cấu hình hiệu lực"** (effective config):
     - a table with key label, value and origin label ("mặc định tổ chức" / "ghi đè dự án");
     - the version `sequence`;
     - a short hash prefix of 12 characters.
   - **"Căn cứ dự án"** (basis): the basis versions list.
3. **Publishing config.**
   - **The form:** one control per known key: a number input 0–6 for each decimals key, and a select for `rounding.mode`. Each control also has a "dùng mặc định" (use default) action, which sends `null`.
   - **What is sent:** only the keys changed from the loaded version. A required "lý do" field (reason, 1–2000 characters) goes with them.
   - **The call:** `{baseVersionId: <loaded id>, values: [...changed], reason}` with `If-Match` = the loaded `etag` and one `intentId` per publish intent. The intent is reused on retry of the same body and renewed when the body changes, as `document-revision-controller` does.
   - **When the button is enabled:** only when something changed, the reason is valid, the user is online and the form is not saving.
   - **Validation:** client-side for type, range and enum. The server's 422 field pointers map back to the controls.
   - **Unknown keys:** a key returned by the server that the page does not know is shown read-only with its raw key, and is never sent.
   - **After 201:** the page shows the returned version as the new loaded state, and clears the form.
   - **Errors:**

     | Response | Page behaviour |
     |---|---|
     | 409 `PRECONDITION_FAILED_STALE`, 409 `CONFIG_BASE_MISMATCH`, or 428 | "cấu hình đã có phiên bản mới" (a newer version exists); reload the version, and keep the user's edits so they can be reapplied |
     | 409 `CONFIG_UNCHANGED` | "không có thay đổi" (no change) |
     | 409 `PROJECT_ARCHIVED` | "dự án đã lưu trữ" (project archived); the form is disabled |
     | 403 | "cần quyền quản lý dự án" (needs project management permission) |
     | offline or 5xx | a retryable message |

     All messages are Vietnamese, in a `project-settings-messages.ts` file.
4. **Basis list, propose and approve.**
   - **The list:** `listBasisVersions` keyset, with `limit` 50 and "tải thêm" (load more). Each row shows:
     - `sequence`;
     - a state label as text, never colour alone; an unknown state is shown raw with a neutral label;
     - `effectiveDate`;
     - the source count;
     - `assumptions`, truncated;
     - the creator;
     - `createdAt`, shown in the user's display timezone (`format-time.ts`).
   - **Proposing ("đề xuất căn cứ"):** a form that lists the project's `APPROVED_ACTIVE` references (`listReferences` `status=APPROVED_ACTIVE`, with code, name and revision) as checkboxes, from 1 to 100. It also has `effectiveDate` (a required date) and optional `assumptions` (at most 4000 characters).
     - **The call:** `createBasisVersion` with `{sourceRevisionIds, effectiveDate, assumptions?}` and one `intentId` per intent.
     - **After 201:** prepend the version, or reload the list.
     - **On 422:** the `/sourceRevisionIds/<i>` pointers mark the matching reference as "không còn hiệu lực" (no longer active).
   - **Approve or reject**, on an `IN_REVIEW` row:
     - **The buttons:** "duyệt" and "từ chối". Each needs a note of 1–2000 characters.
     - **The call:** `approveBasis` with `path {projectId, versionId}`, `If-Match` = the row `etag`, and body `{decision, revisionId: versionId, note}`.
     - **Hidden buttons:** the buttons are hidden when the row's `createdBy` equals the signed-in user id (`bootstrap.userId`). The server still enforces dual control.
     - **After 201:** reload the list, so the previous active basis shows as superseded.
     - **Errors:**

       | Response | Page behaviour |
       |---|---|
       | 403 with `details.reason: "DUAL_CONTROL"` | "người đề xuất không được tự duyệt" (the proposer cannot approve their own) |
       | other 403 | "cần quyền duyệt kỹ thuật" (needs technical approval permission) |
       | 409 stale, `BASIS_STATE_INVALID` or `BASIS_REVISION_MISMATCH` | reload the list with "căn cứ đã thay đổi" (the basis has changed) |
       | 409 `BASIS_SOURCE_NOT_ACTIVE` | "có tài liệu căn cứ không còn hiệu lực" (a basis document is no longer active) |
5. **Lifetime.** Controllers are per project. Changing the project disposes them, so late responses are discarded, and items whose `projectId` differs are dropped. Sign-out clears the page state.
6. **Accessibility:** follow the existing pages: labelled inputs, errors linked with `aria-describedby`, and a status region for save results.
7. **Dev mock:** `dev/mock-bridge.ts` and `dev/fixtures.ts` serve the five methods with in-memory state, so that `npm run dev:mock -w apps/desktop` shows the page working:
   - a publish bumps the sequence;
   - an approve supersedes the previous active basis;
   - the creator gets the `DUAL_CONTROL` 403.

## Out of scope
- **Backend changes**, including a config version list or reading an old version.
- **Project metadata, BEP and design mode.** Design mode is `project.mode`, edited through `updateProject` on the project-management page.
- **Downstream stale banners, and basis `methodRefs`.**
- **Capability-based hiding of the publish form.** The renderer has no capability list for a project. It relies on the 403 messages above; only the dual-control hide uses `createdBy`.

## Rules
- **One stack per issue:**
  - main: `apps/desktop/src/main`;
  - renderer: `apps/desktop/src/renderer`, and the dev mock in `apps/desktop/dev`.
- **Tests:**
  - controller and page tests use the existing fake bridge;
  - main dispatcher tests cover the three new forwarded methods, including `etag` relay and the `Idempotency-Key` on `createBasisVersion`.
- **Suggested order:**
  1. Main: forward the three methods (decision 1).
  2. Renderer: the page shell, the effective config view and publishing (decisions 2, 3, 5, 6), plus the mock for the config methods.
  3. Renderer: the basis list, propose and approve (decisions 4, 5, 6), plus the mock for the basis methods.
- **Dependencies:**
  - every issue depends on PR #356 being merged;
  - issue 3 depends on issue 2, which creates the page;
  - issues 2 and 3 do not need issue 1 for their unit tests, which use the fake bridge.
