# Intake brief: create, approve and archive project references on the desktop (R2-PROJECT-05 sources, PRD 07 references)

This brief scopes one intake. Issue bodies may cite it (it is committed on the feature branch) and must also cite the PRD and contracts named below.

## Goal
In the references section of the desktop **Dự án** page (`ProjectReferencesView` inside `ProjectDocumentsPage`, route `project`), a member can register a ready project document as a reference. Another member with `technical.approve` approves or rejects it, and a project manager archives references.

Today the section only lists references. The project basis (f62) can only use `APPROVED_ACTIVE` references, so without this flow the basis form has nothing to pick on a real backend.

The backend for every operation already exists on `main`, and main already forwards all three mutations (`FORWARDED_MUTATIONS`). This intake is renderer and dev mock only.

Contracts, binding as written (`docs/prd/contracts/desktop-bridge.json`, schemas in `docs/prd/contracts/schemas/`):
- **`shared.createReference`:** `POST /projects/{projectId}/references`, with `Idempotency-Key` (owned by main) and body `reference-create.json`, returning 201 with `project-reference.json`. The body:
  - required: `sourceRevisionId` (uuid), `code` (minLength 1), `title` (minLength 1), `category` (`standard`, `bim`, `guide` or `other`) and `ownerId` (uuid);
  - optional: `discipline` (string) and `effectiveDate` (date).
- **`shared.approveReference`:** `POST /projects/{projectId}/references/{referenceId}/approvals`, with If-Match = the row `etag`, returning 201 with `approval-record.json`. The body is `approval-decision.json`: `{decision: APPROVE|REJECT, revisionId, note}`.
- **`shared.archiveReference`:** `POST /projects/{projectId}/references/{referenceId}/archive`, with If-Match = the row `etag` and body `archive-command.json` (`reason`, 1–2000 characters), returning 200 with `project-reference.json`.
- **Already used by the page:**
  - `shared.listReferences`: each `project-reference.json` item has `id`, `sourceRevisionId`, `code`, `title`, `category`, `discipline?`, `ownerId`, `effectiveDate?`, `state` (`DRAFT`, `IN_REVIEW`, `APPROVED_ACTIVE`, `SUPERSEDED`, `ARCHIVED`), `revision` and `etag`. It has no `createdBy`.
  - `shared.listDocuments`: `status=READY` lists documents whose source is ready, and each `design-document.json` has `sourceRevisionId`, `code` and `name`.
  - `shared.listMembers` (f63): `membership.json` with `userId`, `roles` and `active`.

Backend behaviour (`apps/backend/src/nanobim_backend/app/references.py`, `api/routes/references.py`):
- **Permissions:**
  - create needs `member.write`;
  - approve needs `technical.approve`;
  - archive needs `project.manage`.
  - Writes to an archived project return 409 `PROJECT_ARCHIVED`.
- **Create:**
  - **Result:** the new reference is created in `IN_REVIEW`.
  - **Whitespace:** `code` and `title` are trimmed; blank values give 422 `VALIDATION_FAILED` at `/code` or `/title`.
  - **Source checks:** an unknown source revision gives 422 `SOURCE_NOT_FOUND` at `/sourceRevisionId`, and a source that is not ready gives 409 `SOURCE_NOT_READY` with `details.state`.
  - **Owner check:** an owner who is not an active member allowed to write gives 422 `OWNER_NOT_ELIGIBLE` at `/ownerId`.
  - **Code check:** a code already used by an open reference gives 409 `REFERENCE_CODE_CONFLICT`. A code equal to an `APPROVED_ACTIVE` reference is allowed, because it is a replacement.
- **Approve and reject:**
  - **Dual control:** the reference's owner and its creator cannot decide (403 `FORBIDDEN`, `details.reason: "DUAL_CONTROL"`).
  - **Stale If-Match:** 409 `PRECONDITION_FAILED_STALE`.
  - **Wrong state:** a reference that is not `IN_REVIEW` gives 409 `REFERENCE_STATE_INVALID` with `details.state`.
  - **`revisionId`:** must equal the reference's `sourceRevisionId`, or the response is 409 `REFERENCE_REVISION_MISMATCH`.
  - **APPROVE:** needs the source still ready (409 `SOURCE_NOT_READY`). The reference becomes `APPROVED_ACTIVE`, and the previous `APPROVED_ACTIVE` reference with the same code becomes `SUPERSEDED`.
  - **REJECT:** the reference goes back to `DRAFT`.
- **Archive:** allowed from `DRAFT`, `IN_REVIEW` and `APPROVED_ACTIVE`; any other state gives 409 `REFERENCE_STATE_INVALID`. A stale If-Match gives 409 `PRECONDITION_FAILED_STALE`, and a missing one gives 428.

PRD:
- **`07_Du_an_tai_lieu_cong_tac.md`:** documents, references and their approval.
- **`19_Requirements.md` § R2-PROJECT-05:** basis built from approved references.
- **`02_PRD_vai_tro_va_quyen.md`:** `technical.approve`, independent of admin, and dual control.
- **`22_Electron_desktop_va_IPC.md`:** main owns `Idempotency-Key`, and the renderer passes `intentId`.

What exists:
- **References section:** `apps/desktop/src/renderer/pages/project-references.tsx` and `project-references-controller.ts` list references with search, a status filter and keyset paging. Messages live in `project-references-messages.ts`, and state labels in `referenceStateLabel`.
- **Renderer patterns to copy:**
  - **Approve and reject with dual control, row ETag, note and an announced result after the list reload:** `basis-decision-controller.ts` and the basis section of `project-settings.tsx` (f62, #362);
  - **A propose form that picks from a loaded list:** `basis-propose*` (f62, #361);
  - **Intent identity:** keyed on body + If-Match, reused only on a retry of the same pair (`project-config-controller.ts:158-160`). Main hashes If-Match into the payload, so reusing an intent under a new ETag is `IDEMPOTENCY_CONFLICT`. This was the f63 lesson (#369, #370).
  - **Member list for a picker:** `project-members-controller.ts` (f63).
- **Dev mock:** `apps/desktop/dev/mock-bridge.ts` serves `listReferences`, `listDocuments` and `listMembers`, but not the three mutations.

## Decisions (taken for this intake; confirm or edit before running)
1. **The create form ("thêm tài liệu căn cứ").** A button in the references section opens the form. Its controls:
   - **Source document:** a select of the project's `READY` documents (`listDocuments` `status=READY`, `limit` 100, showing code and name). The chosen document's `sourceRevisionId` is sent. When there are more than 100, show a note "chỉ hiện 100 tài liệu đầu, dùng tìm kiếm" (only the first 100 documents are shown; use search), with a search box that passes `q`.
   - **`code` and `title`:** required text inputs, trimmed. The client caps `code` at 40 characters and `title` at 200, matching the project fields.
   - **`category`:** a select with Vietnamese labels: "tiêu chuẩn", "BIM", "hướng dẫn", "khác".
   - **`discipline`:** an optional text input.
   - **`effectiveDate`:** an optional date input.
   - **`ownerId`:** a select of active members whose roles include anything other than `VIEWER` (`listMembers`, `limit` 100), showing the user id with "(bạn)" (you) for `bootstrap.userId`. It defaults to the signed-in user when they are listed.
   - **Dual-control hint:** the form says that the owner and the creator cannot approve the reference.
2. **Calling create.**
   - **The call:** `createReference` with one `intentId` per intent, reused only on a retry of the same body.
   - **After 201:** the list reloads, the form closes, and a status line, rendered by the section (not the unmounted form), announces "đã gửi duyệt <code>" (sent for approval).
   - **Errors:**

     | Response | Form behaviour |
     |---|---|
     | 409 `REFERENCE_CODE_CONFLICT` | "mã tài liệu căn cứ đang được dùng" (the reference code is in use), on the code field |
     | 409 `SOURCE_NOT_READY` | "tài liệu nguồn chưa sẵn sàng" (the source document is not ready); reload the document list |
     | 422 `SOURCE_NOT_FOUND` | "tài liệu nguồn không còn" (the source document no longer exists), on the document select; reload the document list |
     | 422 `OWNER_NOT_ELIGIBLE` | "người phụ trách phải là thành viên có quyền ghi" (the owner must be a member who can write), on the owner select |
     | 422 `VALIDATION_FAILED` | a message on the control its pointer (`/code`, `/title`, …) names |
     | 409 `PROJECT_ARCHIVED` | "dự án đã lưu trữ" (project archived); the form is disabled |
     | 403 | "cần quyền ghi trong dự án" (needs write permission in the project) |
     | offline or 5xx | a retryable message that keeps the draft |
3. **Approve and reject, on `IN_REVIEW` rows.**
   - **The buttons:** "duyệt" (approve) and "từ chối" (reject). Each needs a note of 1–2000 characters.
   - **The call:** `approveReference` with `path {projectId, referenceId}`, If-Match = the row `etag`, and body `{decision, revisionId: row.sourceRevisionId, note}`.
   - **Hidden buttons:** the buttons are hidden when `row.ownerId` equals `bootstrap.userId`. The list has no `createdBy`, so the server alone enforces that the creator cannot decide.
   - **After 201:** the list reloads, so a superseded reference shows its new state, and the result is announced in the section's status region.
   - **Errors:**

     | Response | Behaviour |
     |---|---|
     | 403 with `details.reason: "DUAL_CONTROL"` | "người phụ trách hoặc người tạo không được tự duyệt" (the owner or the creator cannot approve) |
     | other 403 | "cần quyền duyệt kỹ thuật" (needs technical approval permission) |
     | 409 `PRECONDITION_FAILED_STALE`, `REFERENCE_STATE_INVALID` or `REFERENCE_REVISION_MISMATCH`, or 428 | "tài liệu căn cứ đã thay đổi" (the reference has changed); reload the list |
     | 409 `SOURCE_NOT_READY` | "tài liệu nguồn chưa sẵn sàng" (the source document is not ready) |
     | 409 `PROJECT_ARCHIVED` | "dự án đã lưu trữ" (project archived) |
     | offline or 5xx | a retryable message that keeps the note |
4. **Archive, on `DRAFT`, `IN_REVIEW` and `APPROVED_ACTIVE` rows.**
   - **The control:** "lưu trữ" (archive) opens an inline confirmation with a required reason (1–2000 characters). When the row is `APPROVED_ACTIVE`, it warns that archiving it removes the reference from future basis proposals.
   - **The call:** `archiveReference` with If-Match = the row `etag`.
   - **After 200:** the list reloads and the result is announced.
   - **Errors:**

     | Response | Behaviour |
     |---|---|
     | 409 stale, `REFERENCE_STATE_INVALID`, or 428 | "tài liệu căn cứ đã thay đổi" (the reference has changed); reload |
     | 403 | "cần quyền quản lý dự án" (needs project management permission) |
     | 409 `PROJECT_ARCHIVED` | "dự án đã lưu trữ" (project archived) |
     | offline or 5xx | retryable |
5. **One open action at a time and intent identity.**
   - **Forms:** only one row form (approve, reject or archive) is open at a time.
   - **Intents:** every mutation keys its intent on body + If-Match (decision-level rule, see "What exists"). A stale reload that changes a row's `etag` means the next submit uses a new `intentId`. Server rules keep a fresh intent from applying a change twice: a second approve is `REFERENCE_STATE_INVALID`, and a second create with the same code is `REFERENCE_CODE_CONFLICT`.
6. **Lifetime.** Controllers are per project, as `ProjectReferencesView` already is. Changing the project disposes them, so late responses are discarded. Sign-out clears the forms.
7. **Accessibility.**
   - Inputs are labelled, and errors are linked with `aria-describedby`.
   - States are shown as text, never colour alone.
   - Results go to a status region that outlives the reload.
   - All messages are Vietnamese, added to `project-references-messages.ts`, and server text is never shown.
8. **Dev mock.** `dev/mock-bridge.ts` and `dev/fixtures.ts` serve the three mutations with in-memory state over the existing reference, document and member fixtures, so that `npm run dev:mock -w apps/desktop` shows the full lifecycle. The mock must cover:
   - a create moving to `IN_REVIEW`;
   - an approve superseding the same-code `APPROVED_ACTIVE` reference;
   - a reject going back to `DRAFT`;
   - an archive;
   - `REFERENCE_CODE_CONFLICT`;
   - `DUAL_CONTROL` for the owner and the creator;
   - an ETag that changes on every write, with a stale If-Match giving 409.

## Out of scope
- **Backend changes**, including a resubmit of a `DRAFT` reference, `createdBy` in the list item, and user display names.
- **Editing a reference's metadata.** The contract has no update operation.
- **The basis section (f62)**, which already reads `APPROVED_ACTIVE` references.
- **Capability-based hiding of controls.** The renderer relies on the 403 messages; only the owner hide uses row data.

## Rules
- **One stack per issue:** renderer `apps/desktop/src/renderer`, and the dev mock in `apps/desktop/dev`. Main needs no change.
- **Tests:** controller and page tests use the existing fake bridge. Each mutation controller tests:
  - that a retry of an unchanged body and ETag after a 5xx reuses the `intentId`;
  - that a submit after a stale reload uses a new one.
- **Suggested order:**
  1. Renderer: the create form (decisions 1, 2, 5–7).
  2. Renderer: approve and reject (decisions 3, 5–7).
  3. Renderer: archive (decisions 4, 5–7).
  4. Dev mock for the three mutations (decision 8).
- **Dependencies:**
  - issues 2 and 3 touch the same row actions in `project-references.tsx`, so issue 3 depends on issue 2;
  - issue 1 depends on nothing;
  - issue 4 depends on nothing, because the renderer unit tests use the fake bridge.
