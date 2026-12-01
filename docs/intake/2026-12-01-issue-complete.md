# Intake brief: complete issue management end to end (P2, R2-ISSUE-01 … R2-ISSUE-07)

This brief scopes one intake. Issue bodies may cite it (it is committed on the feature branch) and must also cite the PRD and contracts named below.

## Goal
Make the acceptance journey of `08_Issues_va_vi_tri.md` § "Acceptance journey tối thiểu" work in the app with two real users: A creates an issue and assigns it to B, B is notified and opens it, B starts, attaches evidence and submits, A reviews the evidence and closes or reopens. Today the journey stops at "submit". The parts exist (f84 list/edit/counts/CSV, f85 finding links, f79–f81 viewpoint and focus) but a user cannot complete the loop:

- Every SUBMIT is rejected by the backend, because the renderer has no evidence input (`issue-transition-controller.ts` sends `evidenceRevisionIds: []`, `domain/issues.py` requires one).
- The submit note and evidence are not stored, so the reviewer has nothing to review. There is no timeline and comments are write-only.
- People are raw UUIDs everywhere, and assigning means typing a UUID.
- Notifications are produced only for "assigned", show a type code and a project UUID, and cannot open the issue.
- The transition form offers all six actions in every state to every role.
- There is no issue code, no assignee or source filter, and no board.

PRD:
- `08_Issues_va_vi_tri.md`, whole chapter: list/board on the same query, card and detail content, create rules, the transition table, location and history.
- `19_Requirements.md` § R2-ISSUE-01 … R2-ISSUE-07, and line 33 (filter and open an issue by keyboard only).
- `07_Du_an_tai_lieu_cong_tac.md` lines 34–36: issue mutations in a DB transaction with their notifications, deep links check the current permission before opening, reassignment notifies the old and the new assignee.
- `22_Electron_desktop_va_IPC.md`: no base64 over IPC, presigned URLs stay in main, the renderer never sets `Idempotency-Key` (API-8).

## Walkthrough
The feature is done when every step below has been performed in the running app. A holds PROJECT_MANAGER or REVIEWER (`issue.manage`, `issue.verify`), B and C hold ENGINEER (`member.write`), V holds VIEWER.

1. A opens the app, selects a project and opens **Quản lý Issues** (`issue-list.tsx`, `shared.listIssues`, `shared.getIssueCounts`, `shared.listMembers`). Each row shows the issue code (`ISS-12`), title, status with icon and label, severity, due date, the assignee's **name**, and the source as a Vietnamese label. An overdue date carries an icon and the word "Quá hạn", not colour alone.
2. A narrows the list by status, severity, assignee, source and overdue, searches by a code and by a title word, then clears all filters with one action. Clicking a metric card applies that card's filter, and the number of rows it then lists matches the card.
3. A switches to **Bảng** (board): one column per status, cards from the same filters, with code, title, severity, assignee name, due date, source and a thumbnail when the issue has an image. A switches back to **Danh sách** and the filters are unchanged.
4. A presses **Tạo issue**: title, description, severity, an assignee chosen **by name** from the active members who may be assigned, a due date from a date picker, and one attached image. An empty title or an unassignable member is refused with a message on the field. The new issue appears with the next code and status Mở (`shared.createIssue`; image through `assets.pick` → `assets.upload` → `shared.finalizeUpload`).
5. A opens the issue. Only the actions A may take in this state are offered. A presses **Phân loại** and the status becomes Đã phân loại (`shared.transitionIssue` TRIAGE).
6. B opens the app. The bell shows an unread count without being opened first. The notification reads as a sentence with the issue code and title ("ISS-12 … được giao cho bạn"). Clicking it opens that issue's detail (`issues/<issueId>` route, `shared.getIssue`).
7. B sees **Bắt đầu** and no close or triage action. B presses it and the status becomes Đang xử lý.
8. B writes a comment. It appears in the timeline with B's name, and is still there after the panel is closed and reopened and after an app restart (`shared.addIssueComment`, `shared.listIssueActivity`).
9. B presses **Nộp**. Without evidence the form refuses and says what is missing. B attaches an image and a note, submits, and the status becomes Đã xử lý, chờ kiểm tra.
10. A has a notification that the issue was submitted, and opens the issue from it. The timeline shows every step so far with who, when and the note, B's evidence as a thumbnail that opens at full size (`assets.getIssueEvidenceImage`), and the image attached at creation.
11. A presses **Mở lại** with a reason. The status becomes Mở lại, B is notified, B starts and submits again with new evidence. The first evidence is still in the timeline.
12. A presses **Xác minh và đóng** with a note and review evidence. The status becomes Đã đóng and B is notified. As the assignee, B never sees this action on their own issue, and a direct call returns 403.
13. A edits title, severity and due date of another issue. While A's form is open, the issue changes underneath (a second window, or the mock's conflict switch). On save A sees which fields differ, keeps the draft, and chooses between taking the server's version and saving their own again.
14. A reassigns an in-progress issue to C by name with a reason. The status becomes Đã phân loại, and both B and C are notified. A closed issue offers no reassign.
15. A presses **Xuất CSV**, saves the file and opens it: it has the issue code and people's names, and Vietnamese text is intact.
16. V opens the list and a detail: everything is readable, no create, edit, transition or comment control is offered.
17. Keyboard only: from the list A tabs to a filter, changes it, opens an issue with Enter, focus lands in the detail panel, Esc closes it and focus returns to the row.
18. Model issues (already built, re-checked here): on **Kiểm tra mô hình**, capture a view and create an issue from it, and create one from a FAIL finding. In the issue detail the captured image shows and **Mở trong Revit** activates the view and selects the elements in Revit.

## Facts the design relies on (verified in code on `main`, 2026-12-01)
- **Transition guards exist and are right** for TRIAGE, START, REOPEN, REASSIGN and SUBMIT (`apps/backend/src/nanobim_backend/domain/issues.py:32-44,99-124`). Error codes: 409 `ISSUE_TRANSITION_INVALID`, 403 `FORBIDDEN`, 422 `VALIDATION_FAILED` with a pointer, 409 `PRECONDITION_FAILED_STALE` with `currentRevision`, 428 without If-Match, 409 `PROJECT_ARCHIVED` (`app/issues.py:497-540`). `openapi.yaml` documents none of them.
- **A transition persists only status and assignee** (`infra/issues_repo.py:46-50,145-164`). The note goes to the audit row's `reason`, cut to 2000 characters, and is never returned. Evidence ids are neither checked nor stored.
- **Uploads already support issue evidence**: purpose `ISSUE_EVIDENCE`, png/jpg, 20 MB (`domain/uploads.py:22,35,41`). An upload returns `sourceRevisionId` (`uploaded-asset.json`), which is what `issue-transition.json#/properties/evidenceRevisionIds` and `issue-comment.json#/properties/attachmentRevisionIds` hold. Main already uploads a viewpoint image this way (`apps/desktop/src/main/viewpoint-upload-handler.ts`) and serves a viewpoint image to the renderer (`assets.getViewpointImage`).
- **Comments** are inserted (`app/issues.py:591-649`) and never selected. There is no list operation.
- **Notifications**: rows are written in the issue's transaction and deduplicated on `(recipient_id, event_id)` (`infra/notifications_repo.py:14-18`). Only "assigned" is produced: on create (`app/issues.py:461-470`) and on an assignee change, to the new and the previous assignee, never to the actor (`:564-578`). The DTO carries `type`, `issueId`, `projectId`. The dev mock uses other type strings (`ISSUE_TRANSITIONED`, …) than the backend.
- **Names**: `users.display_name` exists and only the CSV export reads it (`infra/issues_repo.py:64-67`). `membership.json` has `userId`, `roles`, `active`, `revision`.
- **No issue code**: `0013_issues.py` has a UUID only. `q` is a title ILIKE (`infra/issue_predicates.py:28-29`).
- **List filters**: status (single), severity, assigneeId, overdue, sourceRevisionId, createdBy, awaitingMyReview. The "Đang mở" count means "not CLOSED", which `listIssues` cannot express.
- **Renderer**: one transition form with a select of all six actions (`issue-transition.tsx:36-44`), UUID text fields for assignees (`issue-create.tsx:112-115`, `issue-transition.tsx:51-63`), a text field for the due date (`issue-create.tsx:117-120`), session-only comments (`issue-comment-controller.ts:21`). An edit conflict closes the form and discards the draft (`issue-edit-controller.ts:175-177,202-206`); `resolveConflict` in `packages/issue-core/src/conditional-mutation.ts:67` is unused. The inbox is a popover that never uses `issueId` (`notifications/InboxPanel.tsx:35-77`) and loads its count only when opened (`inbox-controller.ts:47-51`). There is no `issues/<id>` route (`packages/app-routes/src/routes.ts`).
- **Dev mock**: one user, any transition accepted from any state (`dev/mock-bridge.ts:585-586`), members without names, no check runs or findings, no local Revit context, MODEL issues without a viewpoint, and an `app://` image URL Vite cannot paint (`:1322`).
- Desktop main forwards every existing issue method once signed in (`apps/desktop/src/main/dispatcher.ts:61-98`).

## Decisions (taken for this intake by the delivery agent; the owner reviews them on the feature PR)
1. **Contract changes. A maintainer SCOPE-2 exception covers `docs/prd/contracts/**`, `docs/prd/manifest.json` and `docs/prd/validation/**` for this feature**, following the precedent of #569 and #580. Regenerate the bundled and generated artifacts and manifest hashes with the repo's scripts. Bridge entries keep the status convention the registry already uses; never change an existing status.
   - **`issue.json`** gains three required fields: `code` (string, `^ISS-[1-9][0-9]*$`, unique in the project, immutable), `allowedActions` (array of the six transition actions the **caller** may take now, possibly empty) and `attachmentRevisionIds` (array of uuid, the images attached at creation, possibly empty).
   - **`issue-create.json`** gains optional `attachmentRevisionIds` (0–10 uuids).
   - **`issue-transition.json`** keeps its shape. Its description and the `transitionIssue` responses document the per-action rules of decision 3 and every error code listed under Facts.
   - **`listIssues`** gains `sourceKind` (`MODEL` | `DOCUMENT` | `GENERAL`) and `open` (boolean, true = status is not CLOSED). `q` matches the title or the code, case-insensitive. `getIssueCounts` and `exportIssues` accept the same two filters, since all three share the predicates.
   - **`membership.json`** gains required `displayName` (string; the user's display name, else their email, else empty).
   - **New `issue-activity.json` and `issue-activity-list.json`**, operation `listIssueActivity`, `GET /projects/{projectId}/issues/{issueId}/activity`, keyset-paged like `listIssues`, oldest first, readable with the same permission as `getIssue`. One entry:
     ```
     { id: uuid, issueId: uuid, at: date-time, actorId: uuid | null,
       kind: CREATED | TRIAGED | STARTED | SUBMITTED | CLOSED | REOPENED | REASSIGNED | EDITED | COMMENTED,
       note: string (≤10000, may be empty),          // transition note, reassign or reopen reason, comment text
       fromStatus, toStatus: issue status | null,
       previousAssigneeId, newAssigneeId: uuid | null,
       changedFields: [ "title" | "description" | "severity" | "dueDate" ],
       evidenceRevisionIds: [uuid],                  // SUBMIT and VERIFY_CLOSE evidence, comment attachments
       repairRevisionId: uuid | null }
     ```
     `additionalProperties: false`, with positive and negative examples.
   - **`notification.json`** gains optional `issueCode` and `issueTitle` (the values when the event happened). `type` becomes an enum of what the backend emits. Keep the existing string for "assigned" exactly as the backend writes it today, and add in the same naming style: submitted, closed, reopened, commented.
   - **`desktop-bridge.json`**: forwarded `shared.listIssueActivity`; **no new upload method**: evidence is attached with the existing `assets.pick` → `assets.upload` → `shared.finalizeUpload` chain (purpose `ISSUE_EVIDENCE`), the way documents are uploaded; desktop-composed `assets.getIssueEvidenceImage` (payload `{projectId, issueId, sourceRevisionId}`) with its own result `issue-evidence-image.json` (png or jpeg, up to 20 MiB, same `app://` transport as `assets.getViewpointImage`). *Changed on 2026-12-01 after the review of #596 rejected a dedicated `assets.uploadIssueEvidence`: it duplicated the existing chain, needed a new rule for desktop-side idempotency, and `viewpoint-image.json` (png, 8 MiB) could not return the jpg or larger files the upload accepts.*
2. **Backend: code.** A per-project counter gives each new issue the next number under the project lock that `createIssue` already takes. The migration backfills existing issues in `created_at, id` order and adds a unique index on `(project_id, number)`. The CSV export gains a first column with the code.
3. **Backend: transitions.**
   - `allowedActions` is computed from the existing domain table for the caller's capabilities, the status, and "caller is the assignee". It must agree with what `transitionIssue` then accepts, proven by one table-driven test over every status × role × assignee-or-not.
   - Evidence ids on SUBMIT and VERIFY_CLOSE, and attachment ids on create and on a comment, must be `ISSUE_EVIDENCE` uploads of the same project that are not REJECTED (the rule `app/viewpoints.py` applies to a viewpoint image). Otherwise 422 with a pointer to the item.
   - **VERIFY_CLOSE now requires a note and at least one evidence id or a `repairRevisionId`**, as the PRD transition table says ("note và review evidence").
   - TRIAGE and START accept an empty note. REOPEN and REASSIGN keep requiring the reason in `note`.
4. **Backend: activity.** A new append-only table `issue_events` gets one row inside the transaction of each create, transition, update and comment, holding the full note (not the 2000-character audit copy), evidence ids and the fields of decision 1. No UPDATE or DELETE path exists for it. The migration backfills one CREATED row per existing issue and one COMMENTED row per existing comment. `listIssueActivity` reads only this table.
5. **Backend: notifications**, each in the mutation's transaction, never to the actor, deduplicated as today, with `issueCode` and `issueTitle`:
   - submitted → every user for whom the issue now matches the `awaitingMyReview` predicate;
   - closed and reopened → the assignee, and the creator when different;
   - commented → the assignee and the creator;
   - assigned → unchanged.
6. **Backend: members.** `listMembers` returns `displayName`.
7. **Desktop main**: forward `shared.listIssueActivity`; add the two `assets.*` handlers beside the viewpoint ones, reusing their upload and image code. `Idempotency-Key` for the upload is derived in main from `intentId`. No file path, URL or bytes reach the renderer except through the existing image transport.
8. **Renderer.**
   - **People**: one project member directory (from `shared.listMembers`, refetched on project change) resolves every user id to a name in the list, board, detail, timeline, comments and pickers. An id that is not in the directory shows "Người dùng đã rời dự án" with the short id in a tooltip. The assignee picker lists active members whose roles grant `member.write`.
   - **List**: code column, source labels (Mô hình, Hồ sơ, Chung), assignee and source filters, "Xóa bộ lọc", metric cards that apply their filter, overdue with icon and text.
   - **Board**: a Danh sách / Bảng switch kept per session. Six columns in the status order of the PRD diagram, each loading its own page from the shared query builder with that status, with "Tải thêm" per column. Thumbnails load lazily for visible cards only. Opening a card opens the same detail panel. No drag and drop: status changes go through the transition forms, which need notes and evidence.
   - **Create**: member picker, native `<input type="date">`, up to 10 images through the pick/upload/finalize chain (one renderer helper, which refuses non png/jpg and files above 20 MiB before uploading) with remove-before-submit.
   - **Transitions**: one button per entry of `issue.allowedActions`, and nothing when it is empty. Each action has its own small form: TRIAGE (shows assignee and severity to confirm, optional note), START (no form, one click), SUBMIT (note and at least one image), VERIFY_CLOSE (note and at least one image), REOPEN (reason), REASSIGN (member picker without the current assignee, and reason). Client checks mirror the server's and the server's 422 pointers map to the fields.
   - **Detail**: a timeline from `shared.listIssueActivity` with name, time, a sentence per kind, the note, and evidence thumbnails that open in a dialog at full size ("Xem ảnh"). Comments are timeline entries, and the comment form appends to it. The existing viewpoint image, "Mở trong Revit" and finding status stay.
   - **Edit conflict**: on 409 `PRECONDITION_FAILED_STALE` keep the form open with the draft, load the current issue, list the fields that differ (using `resolveConflict` from issue-core), and offer "Dùng bản mới" and "Lưu bản của tôi" (a new attempt with the new ETag and a new intent id).
   - **Notifications**: a sentence per type with the issue code and title and the project's name, an unread count loaded at start and refreshed on the events the app already receives, and a click that marks it read and opens `issues/<issueId>` for that project. A 403 or 404 from `getIssue` shows "Bạn không còn quyền xem issue này." and opens nothing.
   - **Route**: `issues/<issueId>` in `packages/app-routes`, opening the list with that issue's detail.
   - **Keyboard**: opening a detail moves focus to its heading, Esc or "Đóng" returns it to the row or card that opened it.
   - All texts in the Vietnamese message catalogs, house tone. Server error text is never shown.
9. **Dev mock**, so the whole walkthrough runs with `npm run dev:mock`:
   - a user switcher in the mock page only (A reviewer, B and C engineers, V viewer), with named members and per-user inbox;
   - the real transition table, `allowedActions`, codes, activity, evidence (the picked file is kept in memory and painted from a `blob:` URL), notifications with the backend's type strings;
   - `?mockConflict=1` makes the next `updateIssue` answer 409 `PRECONDITION_FAILED_STALE` after changing the stored issue;
   - a fake local Revit context, one seeded check run with a FAIL finding, and a MODEL issue with a paintable viewpoint image, so capture → issue, finding → issue and "Mở trong Revit" are reachable;
   - every mock result validates against its schema.
10. **Out of scope**, each a different capability or blocked outside this repo:
    - creating DOCUMENT-source issues and opening a document page (document review, chapter 09; existing DOCUMENT issues still list and open);
    - finding exceptions with reason and expiry (R2-ISSUE-08, acts on findings in model check);
    - annotated overlays on images;
    - sheet and viewport targets, cross-revision reconciliation (R2-REVIT-08);
    - offline drafts, e-mail or Teams delivery, overdue reminders (need a scheduler);
    - bulk hand-over of open issues when a member is removed (the 409 block exists; a manager reassigns each issue).
11. **Added after running the walkthrough in the real app** (real Keycloak, API, object store and Revit 2024, 2026-12-01). The dev mock bypasses main and the backend, so none of these showed in tests:
    - `local.listOpenDocuments` had no branch in the command and result envelopes, so main refused it: branches added, and `validate_package.py` now checks every bridge entry has its envelopes (#618).
    - The agent did not advertise `agent.focusTarget`, so "Mở trong Revit" was always unsupported: capability added.
    - The dev compose stack could not serve a signed-in desktop (Keycloak volume, `sub` claim, contracts in the image, object store credentials, bucket, presign host): fixed, and `ensure-bucket` added to the seed tool (#619).
    - `desktop.bootstrap.userId` was the IdP subject, not the backend user id: new `getCurrentUser` (`GET /me`), bootstrap reports the backend id, and the sidebar shows the user's name (#620, #621).
    - `assets.upload` failed on every file: main read the file twice through one handle and the first pass closed it. It now reads by position (`upload-source.ts`).
    - The previous assignee of a reassigned issue was told it was "assigned to you": new notification type `issue.unassigned` (#622).
    - The issue forms on "Kiểm tra mô hình" kept the user id field and showed to users without `issue.manage`: they use the same name picker and permission check as the list.
    - The issue board and "issue from a finding" did nothing in a dev run (controllers disposed by React StrictMode's effect replay): both create their controller in the effect. The dev mock now lists the fake Revit's open document.
    - After a change in the detail panel the list row, the board and the timeline follow it. The edit form uses a date input.

## Suggested issues
1. **Contracts I: issue, create, transition docs, list filters, membership, notification** (decision 1, first five and seventh bullets), with the SCOPE-2 exception comment. Acceptance: examples validate including negative ones; artifacts and manifest current. Independent.
2. **Contracts II: issue activity schemas, `listIssueActivity`, and the three bridge entries** (decision 1). Depends on 1.
3. **Backend: issue code** (decision 2): migration and backfill, DTO, search by code, CSV column. Tests: concurrent creates get distinct consecutive codes; backfill order; `q=ISS-3` and `q=iss-3`. Depends on 1.
4. **Backend: `sourceKind` and `open` filters** on list, counts and export. Test: the `open` count equals the number of rows `listIssues?open=true` returns for the same actor. Depends on 1.
5. **Backend: `displayName` on members.** Depends on 1.
6. **Backend: `issue_events` and `listIssueActivity`** (decision 4). Tests: one row per mutation in the same transaction, full-length note, pagination, permission, backfill. Depends on 2.
7. **Backend: evidence and attachments** (decision 3, bullets 2–4): validation, storage in the event, `attachmentRevisionIds` on create and in the DTO, VERIFY_CLOSE rule. Tests: each rejected id kind with its pointer; earlier evidence survives a second submit. Depends on 6.
8. **Backend: `allowedActions`** with the table-driven agreement test. Depends on 1.
9. **Backend: notifications** for submitted, closed, reopened, commented, with `issueCode` and `issueTitle` (decision 5). Tests: recipients per type, never the actor, a retry adds no row, no leak across projects. Depends on 1.
10. **Backend end-to-end test of the acceptance journey** with two users through the API: create → notify → triage → start → comment → submit refused without evidence → submit → reopen → submit → close refused for the assignee → close, then the activity list in order, plus the ETag race. Depends on 3–9.
11. **Desktop main**: forward `shared.listIssueActivity`, add `assets.getIssueEvidenceImage` (png and jpeg), the renderer evidence attach helper, preload exposure (decision 7). Depends on 2.
12. **Dev mock I**: users, names, codes, transition table, `allowedActions`, activity, evidence, notifications, filters, `mockConflict` (decision 9). Depends on 2.
13. **Dev mock II**: fake Revit context, seeded check run with a finding, MODEL issue with a paintable image (decision 9). Depends on 12.
14. **issue-core**: query builder support for `sourceKind`, `open` and the board's per-status queries; a pure function from action to the fields its form needs and their checks. Depends on 1.
15. **Renderer: member directory, names, code column, source labels.** Depends on 12.
16. **Renderer: list filters**, clear all, metric cards as filters, overdue icon and text. Depends on 14 and 15.
17. **Renderer: create form** with member picker, date input and image attachments. Depends on 11 and 15.
18. **Renderer: transition buttons and per-action forms with evidence.** Depends on 11, 14 and 15.
19. **Renderer: timeline, persisted comments, evidence dialog.** Depends on 11 and 15.
20. **Renderer: edit conflict with diff and kept draft.** Depends on 12.
21. **Renderer: board view with cards and lazy thumbnails.** Depends on 16.
22. **Route `issues/<issueId>` and notifications**: sentences, unread count at start, open the issue, permission message. Depends on 15.
23. **Renderer: keyboard and focus** for list, board and detail. Depends on 19 and 21.
