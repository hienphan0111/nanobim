# Intake brief: project details, archive, clone and members on the desktop project-management page (R2-PROJECT-02, R2-PROJECT-04, PRD 01 `project-management`)

This brief scopes one intake. Issue bodies may cite it (it is committed on the feature branch) and must also cite the PRD and contracts named below.

## Goal
On the desktop **Quản lý dự án** page (route `project-management`, `ProjectCatalogPage`), a member opens a project row's details. From there, a `project.manage` member can:
- edit the project's metadata;
- archive the project;
- clone it into a new project;
- add members, change their roles, and remove them.

The backend for every operation already exists on `main`. This intake is desktop-only.

Contracts, binding as written (`docs/prd/contracts/desktop-bridge.json`, schemas in `docs/prd/contracts/schemas/`):
- **Project reads and mutations:**
  - `shared.getProject`: `GET /projects/{projectId}`, returning `project.json` and the success-frame `etag`. It also works for archived projects.
  - `shared.updateProject`: `PATCH /projects/{projectId}`, body `project-update.json`, If-Match = the project `etag`, returning `project.json`. The body takes `minProperties: 1` of these fields: `code` (1–40), `name` (1–200), `ownerId`, `mode` (`DESIGN`, `MODEL_FROM_DESIGN`), `phase`, `timezone`, `startDate`, `endDate`.
  - `shared.archiveProject`: `POST /projects/{projectId}/archive`, body `archive-command.json` (`reason`, 1–2000 characters), If-Match, returning `project.json` with `archived: true`.
  - `shared.cloneProject`: `POST /projects/{projectId}/clone`, body `project-clone.json` (`newCode`, `newName`, `copyConfig`, `copyTemplates`, all required), If-Match = the **source** project `etag`, returning 201 with the new `project.json`.
- **Members:**
  - `shared.listMembers`: `GET /projects/{projectId}/members`, keyset (`limit` 1–100), returning `member-list.json`. Each item is `membership.json`: `userId`, `roles` (`PROJECT_MANAGER`, `REVIEWER`, `ENGINEER`, `VIEWER`), `active` and `revision`. The success-frame `etag` is the members ETag.
  - `shared.manageMembers`: `PATCH /projects/{projectId}/members`, body `membership-update.json`, If-Match = the members `etag`, returning `{revision, members}` and a new members `etag`. The body holds `changes` (1–100 items), each `{action: ADD|UPDATE|REMOVE, userId, roles?, handoverUserId?, reason}`.

Backend behaviour (`apps/backend/src/nanobim_backend/app/projects.py`, `app/members.py`, `api/routes/projects.py`, `api/routes/members.py`):
- **Permissions:**
  - `updateProject`, `archiveProject` and `manageMembers` need `project.manage`;
  - `cloneProject` needs both org admin and `project.manage` on the source. The source may be archived.
- **Archived projects:** a write to an archived project returns 409 `PROJECT_ARCHIVED`. Clone is the exception.
- **`updateProject` checks:**
  - `timezone` must be an IANA name;
  - `endDate` must not be before `startDate`;
  - a code already used in the tenant gives 409 `PROJECT_CODE_CONFLICT`;
  - field errors come back as 422 `VALIDATION_FAILED` with pointers `/body/<field>`.
- **`cloneProject`:** a used code also gives 409 `PROJECT_CODE_CONFLICT`. Blank values give 422 at `/body/newCode` and `/body/newName`. The clone carries no issues, chats or model bindings.
- **`manageMembers` checks:**
  - **ADD** needs an active tenant user that is not already an active member. Otherwise it returns 422 with a pointer at `/body/changes/<i>/userId`, with code `VALIDATION_FAILED` or `MEMBER_ALREADY_ACTIVE`.
  - **UPDATE and REMOVE** need an active member, or the response is 422 `MEMBER_NOT_FOUND` at `/body/changes/<i>/userId`.
  - **`roles`:** non-empty, unique and from the enum, or 422 at `/body/changes/<i>/roles`.
  - **`handoverUserId`:** must be another member who is still active after the change, or 422 at `/body/changes/<i>/handoverUserId`.
  - **Removing a member with open work** (open issues or pending approvals) returns 409 `MEMBER_HAS_OPEN_WORK`, with `details: {userId, openIssueCount, pendingApprovalCount}`.
  - **The last active `PROJECT_MANAGER`:** a change that leaves none returns 409 `LAST_PROJECT_MANAGER`.
- **Stale If-Match** returns 409 `PRECONDITION_FAILED_STALE`, and a missing If-Match returns 428. A 404 `NOT_FOUND` hides a project the caller cannot see.

PRD:
- **`01_UI_baseline_va_pham_vi.md`:** the `project-management` row: "Cards/table, member/owner/archive/duplicate".
- **`19_Requirements.md` § R2-PROJECT-02:** "CRUD metadata, owner/members, mode DESIGN hoặc MODEL_FROM_DESIGN, giai đoạn và ngày hợp lệ". Its required failure case: "Không xóa owner cuối hoặc thành viên đang giữ issue mà chưa bàn giao".
- **`19_Requirements.md` § R2-PROJECT-04:** "Nhân bản cấu hình có lựa chọn; archive là soft state".
- **`07_Du_an_tai_lieu_cong_tac.md`:** membership removal checks open issues and approvals, and needs a handover or an explicit, audited manager decision.
- **`22_Electron_desktop_va_IPC.md`:** main owns `Idempotency-Key`, and the renderer passes `intentId`.

What exists:
- **Forwarding in main:** `apps/desktop/src/main/dispatcher.ts` forwards `shared.updateProject`, `shared.archiveProject`, `shared.cloneProject` and `shared.manageMembers` (`FORWARDED_MUTATIONS`). It does not forward `shared.getProject` or `shared.listMembers`.
- **The page:** `apps/desktop/src/renderer/pages/project-catalog.tsx` (`ProjectCatalogPage`) and its controller. The page lists projects with keyset paging, filters, a create form (`project-create.tsx`) and a "chọn" (select) row action.
- **Shared state:** `CurrentProjectStore` (`current-project.ts`) holds `{projectId, code, name, timezone}`.
- **Renderer patterns to copy:**
  - **Captured ETag, intent, and 409/428 handling:** `document-revision-controller.ts` and `project-config-controller.ts`;
  - **A form with field-pointer errors:** `project-create.tsx` and its controller;
  - **Keyset lists:** `keyset-list.ts`;
  - **Per-project lifetime and an announced result:** `project-settings.tsx`;
  - **Offline:** `offlineDecision`.
- **Dev mock:** `apps/desktop/dev/mock-bridge.ts` and `dev/fixtures.ts` serve `listProjects` and `createProject`, but none of the six methods here.

## Decisions (taken for this intake; confirm or edit before running)
1. **Main forwards the two reads.** Add `shared.getProject` and `shared.listMembers` to `FORWARDED_METHODS`. Main relays the `ETag` response header as the success-frame `etag`, as it already does. Nothing else changes in main, and the `desktop-bridge.json` statuses stay as they are.
2. **A details panel on the catalog page.** Each catalog row gets a "chi tiết" (details) action, enabled for archived rows too. It opens a `ProjectDetailPanel` for that row below the table; it does not change the current project. Opening another row replaces the panel, and "đóng" (close) closes it.
   - **Loading:** the panel loads `getProject` and keeps the returned project and its `etag` as the loaded state. Every project mutation uses that `etag` as If-Match.
   - **Archived projects:** the panel shows a "đã lưu trữ" (archived) label. The edit, archive and member-change controls are disabled, and only clone stays available.
   - **Lifetime:** each panel has its own controllers, keyed by `projectId`. Closing the panel or switching row disposes them, so late responses are discarded. Sign-out clears the panel.
3. **Editing metadata (`updateProject`).**
   - **The form:** one control per field:
     - `code`, `name` and `phase`: text inputs;
     - `mode`: a select with the same labels as the create form;
     - `timezone`: a text input;
     - `startDate` and `endDate`: date inputs.
     It is prefilled from the loaded project.
   - **What is sent:** only the fields that changed. Save is enabled only when something changed, the client checks pass, the user is online and the form is not saving.
   - **Client checks:** `code` 1–40 and `name` 1–200 after trimming, and `endDate` not before `startDate`. Server 422 `/body/<field>` pointers map back to the controls.
   - **The call:** If-Match = the loaded `etag`, and one `intentId` per intent, reused on a retry of the same body and renewed when the body changes.
   - **After 200:** the response becomes the loaded state, with its new `etag`. The catalog row shows the new values without a full reload. If this project is the current project, `CurrentProjectStore.select` is called with the new code, name and timezone.
   - **`ownerId`:** not editable in this intake (see Out of scope).
4. **Archiving (`archiveProject`).**
   - **The control:** "lưu trữ dự án" (archive project) opens an inline confirmation with a required "lý do" (reason, 1–2000 characters) and a confirm button.
   - **After 200:** the panel shows the archived state and the catalog row shows "đã lưu trữ". If this project is the current project, the current project is cleared.
   - Restore is out of scope; the contract has no restore operation.
5. **Cloning (`cloneProject`).**
   - **The form:** "nhân bản dự án" (clone project) has:
     - `newCode` (required, 1–40 after trimming);
     - `newName` (required, 1–200 after trimming);
     - a "sao chép cấu hình" (copy config) checkbox, `copyConfig`, default on;
     - a "sao chép mẫu" (copy templates) checkbox, `copyTemplates`, default off.
   - **The call:** If-Match = the loaded source `etag`, with one `intentId` per intent.
   - **After 201:** the catalog list reloads, and a status line announces the new project's code. The current project does not change.
6. **Members.**
   - **The list:** a "Thành viên" (members) section in the panel loads `listMembers` with `limit` 50 and a "tải thêm" (load more) action. It keeps the newest page's `etag` as the members ETag.
   - **Each row shows:**
     - the `userId`, with "(bạn)" (you) when it equals `bootstrap.userId`;
     - the roles as text labels: "quản lý dự án", "người duyệt", "kỹ sư", "người xem". An unknown role is shown raw.
     - active or inactive, as text.
     Inactive members are listed but have no actions.
   - **Adding a member:** "thêm thành viên" (add member) takes a user id (a UUID; there is no user directory yet), at least one role as checkboxes, and a required reason (1–2000 characters).
   - **Changing roles:** "đổi vai trò" (change roles) on an active row edits that row's roles, with a required reason.
   - **Removing a member:** "gỡ" (remove) on an active row takes a required reason and an optional "bàn giao cho" (hand over to) select. The select lists the other active members.
   - **The call:** each action sends one `manageMembers` call with a single change. If-Match = the members `etag`, with one `intentId` per intent.
   - **After 200:** the list reloads, and a status line announces the result.
   - **Errors:**

     | Response | Panel behaviour |
     |---|---|
     | 409 `PRECONDITION_FAILED_STALE`, or 428 | "danh sách thành viên đã thay đổi" (the member list has changed); reload the list and keep the open form's input |
     | 409 `MEMBER_HAS_OPEN_WORK` | "thành viên còn {openIssueCount} issue mở và {pendingApprovalCount} phê duyệt chờ" (the member still has open issues and pending approvals), using the `details` counts |
     | 409 `LAST_PROJECT_MANAGER` | "dự án phải còn ít nhất một quản lý" (the project must keep at least one manager) |
     | 422 `MEMBER_ALREADY_ACTIVE` | "người dùng đã là thành viên" (the user is already a member), on the user id field |
     | 422 `MEMBER_NOT_FOUND` | "thành viên không còn hoạt động" (the member is no longer active); reload the list |
     | 422 `VALIDATION_FAILED` at `/body/changes/0/<field>` | a message on the matching control |
     | 409 `PROJECT_ARCHIVED` | "dự án đã lưu trữ" (project archived); reload the panel |
     | 403 | "cần quyền quản lý dự án" (needs project management permission) |
     | offline or 5xx | a retryable message |
7. **Errors for project mutations** (edit, archive, clone):

   | Response | Panel behaviour |
   |---|---|
   | 409 `PRECONDITION_FAILED_STALE`, or 428 | "dự án đã được cập nhật" (the project was updated); reload `getProject`, and keep the user's edits so they can be reapplied |
   | 409 `PROJECT_CODE_CONFLICT` | "mã dự án đã tồn tại" (the project code already exists), on the code field |
   | 409 `PROJECT_ARCHIVED` | "dự án đã lưu trữ" (project archived); reload the panel |
   | 422 `VALIDATION_FAILED` | a message on the field its pointer names |
   | 403 | edit and archive: "cần quyền quản lý dự án"; clone: "cần quyền quản trị tổ chức và quản lý dự án" (needs org admin and project management permission) |
   | 404 | "không tìm thấy dự án" (project not found); close the panel and reload the catalog |
   | offline or 5xx | a retryable message |

   All panel messages are Vietnamese, in a `project-detail-messages.ts` file. Server text is never shown.
8. **Accessibility:** follow the existing pages:
   - labelled inputs;
   - errors linked with `aria-describedby`;
   - a status region for save results;
   - focus moves to the panel heading when the panel opens.
9. **Dev mock.** `dev/mock-bridge.ts` and `dev/fixtures.ts` serve the six methods with in-memory state, so that `npm run dev:mock -w apps/desktop` shows the panel working. The mock must cover:
   - ETags that change on every write;
   - `PROJECT_CODE_CONFLICT`;
   - archive blocking further writes;
   - a clone appearing in `listProjects`;
   - `LAST_PROJECT_MANAGER`;
   - one seeded member with open work, who gets `MEMBER_HAS_OPEN_WORK` on remove.

## Out of scope
- **Backend changes**, including restore of an archived project and a user directory or display names for members.
- **Changing `ownerId`.** It needs a user picker, which waits for a user directory.
- **Personal pins, card view and export** for the catalog (R2-PROJECT-03).
- **Batch member changes.** The contract allows up to 100 changes per call, but the UI sends one.
- **Capability-based hiding of controls.** The renderer has no per-project capability list. It relies on the 403 messages above, as the project-settings page does.

## Rules
- **One stack per issue:**
  - main: `apps/desktop/src/main`;
  - renderer: `apps/desktop/src/renderer`, and the dev mock in `apps/desktop/dev`.
- **Tests:**
  - controller and page tests use the existing fake bridge;
  - main dispatcher tests cover the two new forwarded reads, including the `etag` relay.
- **Suggested order:**
  1. Main: forward `getProject` and `listMembers` (decision 1).
  2. Renderer: the details panel, metadata edit and archive (decisions 2, 3, 4, 7, 8).
  3. Renderer: clone (decisions 5, 7, 8).
  4. Renderer: members list and add, change and remove (decisions 6, 8).
  5. Dev mock for the six methods (decision 9).
- **Dependencies:**
  - issues 3 and 4 depend on issue 2, which creates the panel;
  - issue 5 depends on nothing; the renderer unit tests use the fake bridge, not the mock;
  - issues 2–4 do not need issue 1 for their unit tests.
