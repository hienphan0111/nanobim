# Intake brief: cancel a source scan safely, and show document pages on the desktop

This brief scopes one intake. Issue bodies may cite it (it is committed on the feature branch) and must also cite the PRD and contracts named below.

## Goal
1. **Cancel the processing of an uploaded file.** While a newly uploaded source file is being scanned, the member who uploaded it can cancel the processing from the desktop. The cancelled file must end in a clear, final state instead of staying "đang xử lý" (processing) forever.
2. **Document pages.** The document detail panel shows the page list of the document's current revision.

## Why the backend must change first
Today the only job kind is `source.scan` (`apps/backend/src/nanobim_backend/worker/handlers/__init__.py`). `cancelJob` (`app/jobs.py`, `cancel_job_in_uow`) already works for every job:
- a `QUEUED` job becomes `CANCELLED` at once;
- a `RUNNING` job becomes `CANCEL_REQUESTED`, and the runner ends it `CANCELLED` at the handler's next checkpoint (`worker/runner.py`, `CancelAtCheckpoint`).

Neither path touches the scanned source revision. It stays `QUARANTINED` or `PROCESSING` with no job left to decide it, so its document shows "processing" forever and can never be used as a reference. The quarantined object also stays in storage.

Contracts, binding as written (`docs/prd/contracts/desktop-bridge.json`, schemas in `docs/prd/contracts/schemas/`):
- **`shared.getJob`:** `GET /projects/{projectId}/jobs/{jobId}`, returning `job.json` (`jobId`, `state`, `progress`, `correlationId`, `resultRef?`, `error?`) and the job ETag as the success-frame `etag`. `state` is one of `QUEUED`, `RUNNING`, `SUCCEEDED`, `PARTIAL`, `FAILED`, `CANCEL_REQUESTED`, `CANCELLED`.
- **`shared.cancelJob`:** `POST /projects/{projectId}/jobs/{jobId}/cancel`, with If-Match = the job ETag and body `job-cancel.json` (`reason`, minLength 1), returning 202 with `job.json` and a new ETag.
  - It needs `member.write`.
  - A job already in a terminal state gives 409 `JOB_ALREADY_TERMINAL` with `details.job`.
  - A stale If-Match gives 409 `PRECONDITION_FAILED_STALE`, and a missing one gives 428.
  - Cancelling a job that is already `CANCEL_REQUESTED` returns it unchanged.
  - Main already forwards it (`FORWARDED_MUTATIONS`).
- **`shared.getDocumentPages`:** `GET /projects/{projectId}/document-revisions/{revisionId}/pages`, returning `page-manifest.json`:
  - `documentRevisionId`;
  - `pages[]`, each with `pageIndex` (≥1), `width`, `height`, `rotation` (0, 90, 180 or 270) and `state` (`READY`, `NOT_EVALUATED` or `FAILED`).

  `pages` is empty for a non-PDF. A source that is not ready gives 409 `SOURCE_NOT_READY`, and an unknown revision gives 404. Main already forwards it (`FORWARDED_METHODS`). `revisionId` is the document's `currentRevisionId` (`design-document.json`).

PRD:
- **`07_Du_an_tai_lieu_cong_tac.md`:** upload, quarantine and scan of source files.
- **`14_Security_settings_van_hanh.md`:** a quarantined object never becomes readable, and no file name, object key or bytes appear in logs, audit or events (SEC-10).
- **`23_Backend_Python_va_web_ve_sau.md`:** jobs, leases, checkpoints and cancellation.
- **`22_Electron_desktop_va_IPC.md`:** main owns `Idempotency-Key`, and the renderer passes `intentId`.

What exists:
- **Backend:**
  - `worker/handlers/source_scan.py` commits `READY` or `REJECTED` under the fencing token, with the audit `source.rejected` and a reason code, and deletes the object of a `REJECTED` revision.
  - `ctx.committing()` makes a finished commit win over a later cancel.
  - The scan job's accepted payload holds `sourceRevisionId` (`uow.outbox.accepted_job_payload`).
- **Desktop renderer:**
  - `pages/source-upload-controller.ts` runs pick → upload → finalize → scan. During `scanning` it polls `getJob` (`createJobTracker`).
  - Its `cancel()` only abandons the local run; it never calls the backend.
  - `pages/document-detail.tsx` shows a document's fields, download and new revision.
- **Pattern for intent identity:** key the intent on body + If-Match, and reuse it only on a retry of the same pair (`project-config-controller.ts:158-160`). Main hashes If-Match into the payload.
- **Dev mock:** `apps/desktop/dev/mock-bridge.ts` serves `getJob`, but not `cancelJob` or `getDocumentPages`.

## Decisions (taken for this intake; confirm or edit before running)
1. **Backend: a cancelled scan rejects its source revision.**
   - **When it applies:** when a `source.scan` job ends `CANCELLED`, by either path:
     - the direct path in `cancel_job_in_uow` for a `QUEUED` job;
     - the checkpoint path in the runner for a `RUNNING` job.
   - **What changes:** the job's source revision moves from `QUARANTINED` or `PROCESSING` to `REJECTED`, with reason code `SCAN_CANCELLED`, in the same transaction as the job's `CANCELLED` transition. It also bumps the revision and writes the audit `source.rejected` with that reason.
   - **The lock order on the direct path:** job row (already locked), then source revision.
   - **Already decided:** a revision already in `READY` or `REJECTED` is left unchanged, because a finished scan commit wins over the cancel.
   - **The hook:** add it per job kind, so the generic job code does not import the scan handler. It is a small registry keyed by kind, called by both paths with the open uow and the job's accepted payload.
2. **Backend: the object of the cancelled revision is deleted after commit, as the `REJECTED` path does.**
   - **A failed delete** is logged without the key and does not undo the cancel.
   - **Never readable:** the object is never readable through `getSourceDownload`, whose existing rule already refuses a non-`READY` source.
3. **Backend tests (Postgres):**
   - **Direct path:** cancelling a `QUEUED` scan job leaves the revision `REJECTED` with `SCAN_CANCELLED`, and its document lists as `REJECTED`.
   - **Checkpoint path:** `CANCEL_REQUESTED`, then the handler's checkpoint gives the same result.
   - **Commit wins:** if the scan commits `READY` before the checkpoint, the revision stays `READY`.
   - **Idempotent replay:** replaying the cancel with the same key returns the stored 202 without a second transition.
   - **Logging:** no object key or file name appears in log records (caplog).
4. **Desktop: a "huỷ xử lý" (cancel processing) button during `scanning`.**
   - **The ETag:** the controller keeps the latest `getJob` frame `etag`. Until one is known, the button is disabled.
   - **The call:** the button asks for a reason (1–2000 characters; default text "người dùng huỷ"). It calls `cancelJob` with If-Match = that ETag and one `intentId`, keyed on body + If-Match.
   - **After 202:** the controller keeps polling until the job is terminal. A `CANCELLED` job ends the run in a new `cancelled-remote` step, announced as "đã huỷ xử lý tệp" (file processing cancelled). The ready step is not used for it.
   - **The existing local `cancel()`** stays as it is, for the picking, uploading and finalizing steps.
   - **Errors:**

     | Response | Behaviour |
     |---|---|
     | 409 `JOB_ALREADY_TERMINAL` | use `details.job.state` as the final state: `SUCCEEDED` shows the normal ready result with "tệp đã xử lý xong, không huỷ được" (the file already finished processing and cannot be cancelled), and other states end the run |
     | 409 `PRECONDITION_FAILED_STALE`, or 428 | poll `getJob` once for a fresh ETag and leave the button enabled; the next press uses a new intent |
     | 403 | "cần quyền ghi trong dự án" (needs write permission in the project) |
     | 404 | "không tìm thấy job" (job not found); end the run as failed |
     | offline or 5xx | a retryable message; polling continues |

     All messages are Vietnamese, in the upload messages file, and server text is never shown.
5. **Desktop: the document pages table.**
   - **Where:** `DocumentDetailPanel` gets a "Trang" (pages) section that loads `getDocumentPages` for `document.currentRevisionId` when the document's `state` is `READY`. When the document is not ready, no request is sent and the section shows "tài liệu đang xử lý" (the document is processing).
   - **The table:**
     - page number;
     - size as `width × height` with the unit "pt";
     - rotation in degrees;
     - state as text: "sẵn sàng" (ready), "chưa đánh giá" (not evaluated), "lỗi" (failed). An unknown value is shown raw.
   - **More than 200 pages:** the table shows the first 200, with a note giving the total and a "hiện thêm" (show more) button that reveals 200 more each time. This is client-side; the manifest is one response.
   - **Empty pages:** "không có thông tin trang (tệp không phải PDF)" (no page information; the file is not a PDF).
   - **Errors:**
     - 409 `SOURCE_NOT_READY` shows "tài liệu đang xử lý";
     - 404 shows "không tìm thấy bản sửa đổi" (revision not found);
     - offline or 5xx is retryable with "tải lại" (reload).
   - **Reloads:** a new revision (`onRevised`) or a different document reloads the section. Late responses for a previous revision are dropped.
6. **Accessibility:**
   - the button and its reason input are labelled;
   - results go to the existing upload status region;
   - the pages table has column headers and a caption.
7. **Dev mock.** `dev/mock-bridge.ts` serves `cancelJob` and `getDocumentPages` over the existing upload and document fixtures:
   - **`cancelJob`:** cancelling a scanning job ends it `CANCELLED` and its source `REJECTED`. It supports `JOB_ALREADY_TERMINAL`, and a stale If-Match gives 409.
   - **`getDocumentPages`:** the PDF fixtures get a manifest of a few pages, including one `NOT_EVALUATED`, and a non-PDF gets an empty `pages`.

## Out of scope
- **Settling a scan job that ends `FAILED` after its retries.** The same stuck-source gap exists there. Note it as a follow-up; do not change it here.
- **A job list or a cancel button for other job kinds.** None exist yet.
- **Page images, thumbnails or a page viewer.** The contract has metadata only.
- **Contract changes.** `SCAN_CANCELLED` is a backend reason code stored on the revision; it is not added to any public schema.

## Rules
- **One stack per issue:**
  - backend: `apps/backend`;
  - renderer: `apps/desktop/src/renderer`;
  - mock: `apps/desktop/dev`.
- **Backend gates:** ruff, mypy and pytest with Postgres. Concurrency tests use the existing patterns (`pg_blocking_pids` observer, `lock_timeout`, no sleeps).
- **Renderer tests:** use the fake bridge. The cancel controller tests:
  - that a retry of an unchanged body and ETag after a 5xx reuses the `intentId`;
  - that a press after a stale reply uses a new one.
- **Suggested order:**
  1. Backend: settle the source revision of a cancelled scan (decisions 1–3).
  2. Renderer: the cancel-processing button in the upload flow (decisions 4, 6).
  3. Renderer: the document pages table (decisions 5, 6).
  4. Dev mock: `cancelJob` and `getDocumentPages` (decision 7).
- **Dependencies:** the renderer issues and the mock do not depend on the backend issue for their tests, and the four issues are independent of each other.
