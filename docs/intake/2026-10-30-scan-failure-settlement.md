# Intake brief: settle the source of a scan job that fails (and close the f65 sweeper gap)

This brief scopes one intake. Issue bodies may cite it (it is committed on the feature branch) and must also cite the PRD and contracts named below. It builds on f65 (PR #384, merged), whose brief is `docs/intake/2026-10-30-scan-cancel-and-pages.md`.

## Goal
When a `source.scan` job ends without deciding its source revision, the revision must still end in a final state, `REJECTED`, instead of staying `QUARANTINED` or `PROCESSING` ("đang xử lý") forever. The desktop must say the processing failed instead of "Tệp đã sẵn sàng."

## The gap today
f65 added a per-kind hook (`app/job_cancel_hooks.py`, `CANCEL_HOOKS = {"source.scan": settle_cancelled_scan}`). It runs only when a job ends `CANCELLED` through `cancel_job_in_uow` (`app/jobs.py`) or through the runner's checkpoint path (`leases.finish`). Four other terminal paths never call it:

| Path | Code | Ends | Job row locked by |
|---|---|---|---|
| Handler raised before its commit | `worker/runner.py` `JobRunner._fail` → `leases.fenced_update(state="FAILED")` | `FAILED`, `INTERNAL_ERROR` | the fenced `UPDATE` |
| Requester lost permission, found at claim | `app/leases.py` `claim_next` → `_revoke` | `FAILED`, `JOB_AUTHORIZATION_REVOKED` | `claim_candidate` |
| Lease expired with no attempts left (`IDEMPOTENT_READ`, `max_attempts=3`), or `NEVER`, or `RECONCILE_REQUIRED` | `app/lease_sweeper.py` `_apply` → `_finish` | `FAILED`, `JOB_RETRY_EXHAUSTED` / `JOB_LEASE_EXPIRED_RECONCILE` | `uow.sweeps.lock_expired` |
| Lease expired while `CANCEL_REQUESTED` | `app/lease_sweeper.py` `_apply`, `case Cancel()` | `CANCELLED` (**f65 gap**: no hook) | `uow.sweeps.lock_expired` |

A job with no registered handler is left to expire, so it reaches the sweeper rows above.

Notes:
- `source.scan` is `RetryClass.IDEMPOTENT_READ`, `max_attempts=3` (`app/uploads.py`, `SCAN_JOB_SPEC`).
- A handler exception fails the job at once; only an expired lease is retried.
- `ctx.committing()` already makes a finished scan commit win: a handler that raises after its commit ends with `context.commit_outcome`, not `FAILED`. That stays.
- `ExpiredJob` (`domain/leases.py`) has no `requested_by`. `ClaimedJob` has it. The runner's `Lease` path gets it from `uow.leases.lock_job(lease).requested_by`, as `leases.finish` does.

Desktop today:
- **The upload controller misreads a failed scan.** `pages/source-upload-controller.ts` `finishWith(jobState, cancelReply)` treats any terminal job that was not a cancel reply as success. A scan job that ends `FAILED` therefore moves the run to `ready`.
- **The upload controllers then act on it.** `document-upload-controller.ts` and `document-revision-controller.ts` react to `ready` by creating a document or revision over a source that never became `READY`.

Contracts, binding as written (`docs/prd/contracts/desktop-bridge.json`, `schemas/job.json`):
- `job.json` `state` includes `FAILED`, with `error` (`code`, `message`, `correlationId`, `retryable`).
- No contract change in this intake.

PRD:
- **`07_Du_an_tai_lieu_cong_tac.md`:** upload, quarantine and scan of source files.
- **`14_Security_settings_van_hanh.md`:** SEC-10. No object key, file name or bytes appear in logs, audit or events, and a quarantined object never becomes readable.
- **`23_Backend_Python_va_web_ve_sau.md`:** jobs, leases, retry classes, sweeper, outbox (DATA-4).

## Decisions (taken for this intake; confirm or edit before running)
1. **Generalize the hook from "cancelled" to "terminal without a decision".**
   - **The registry:** keyed by kind, and called with the job's terminal state, `CANCELLED` or `FAILED`.
   - **The scan hook:** maps `CANCELLED` to reason `SCAN_CANCELLED` (unchanged) and `FAILED` to a new reason `SCAN_FAILED`, in `app/source_scan.py`.
   - **Kept from f65:**
     - only a `QUARANTINED` or `PROCESSING` revision moves to `REJECTED`, and `READY` or `REJECTED` is left alone;
     - the revision is bumped and the audit `source.rejected` is written with the reason;
     - the settlement returns the object key to delete after commit.
   - **No new hook per path.** Keep the existing module layout. Renaming `settle_cancel` and `CANCEL_HOOKS` is allowed, but not required, as long as the existing f65 callers and tests keep passing.
2. **Every path in the table settles in the same transaction as the job's terminal write, after the job row lock.** The lock order is job row, then source revision, as in f65.
   - **`JobRunner._fail`:**
     - the `FAILED` write and the hook run in one transaction, which locks the job row through the lease as `leases.finish` does;
     - a `LeaseLost` settles nothing and leaves the revision unchanged;
     - the job event and the `job.failed` outbox behaviour stay as they are today.
   - **`_revoke`:** runs the hook with `claimed.requested_by`.
   - **The sweeper:**
     - both the `FAILED` cases and the `Cancel()` case run the hook;
     - `ExpiredJob` gains `requested_by`, read by `lock_expired`;
     - the sweep stays one transaction for the whole batch.
3. **Delete objects after commit on every path.**
   - **`claim_next` and `sweep_expired` hand their settlements back to the runner,** which owns the object store and calls the existing `run_post_commit` after the transaction commits. The exact return shape is the implementer's choice; keep `SweepResult` counts as they are.
   - **A failed delete** logs the exception class only and never undoes the transition.
4. **The audit actor on all four paths is the job's `requested_by`.** These are system transitions, and the f65 checkpoint path already does this.
5. **One reason, `SCAN_FAILED`, for every `FAILED` path.** The specific cause stays in the job's `error.code`. `SCAN_FAILED` is a backend reason code stored on the revision. It is not added to any public schema.
6. **Desktop: a failed scan is a failure, not "ready".**
   - **When the controller's own polling sees `FAILED`:** in `finishWith`, a terminal `FAILED` (or `PARTIAL`) that did not come from a cancel reply ends the run in step `failed`, with error code `JOB_FAILED` (or `JOB_PARTIAL`). The asset is kept.
   - **`CANCELLED` and `SUCCEEDED` behave as today.**
   - **Messages:** add `JOB_FAILED: "Xử lý tệp thất bại. Hãy tải tệp lên lại."` and `JOB_PARTIAL` with the same text to the `errors` map of both `project-documents-messages.ts` and `document-detail-messages.ts`. Server text is never shown.
   - **No document or revision is created** for a failed scan. Both upload controllers already ignore any step other than `ready`; add tests that prove it.
7. **Dev mock.**
   - **A way to make a scan fail:** add a `scanFails` option (or extend the existing reject switch) to `dev/mock-bridge.ts`. A scanning job then ends `FAILED` with `error.code: "JOB_RETRY_EXHAUSTED"` after `scanPolls` polls, and its source `REJECTED`.
   - **Defaults stay as they are.**

## Tests
- **Backend (pytest with Postgres), one test per path:**
  - **`_fail`:** a scan handler that raises before commit leaves the revision `REJECTED` with `SCAN_FAILED`. The document lists as `REJECTED`, one `source.rejected` audit row is written with the job's `requested_by`, and the object is deleted.
  - **`_revoke`:** a scan job whose requester lost `member.write` before claim gives the same result.
  - **Sweeper:**
    - a `RUNNING` scan whose lease expired on its last attempt gives the same result;
    - a `CANCEL_REQUESTED` scan whose lease expired gives `REJECTED` with `SCAN_CANCELLED`.
  - **Commit wins:** a handler that raises after `ctx.committing()` committed `READY` keeps `READY`, and the job ends with the commit outcome.
  - **`LeaseLost` in `_fail`:** the revision is unchanged.
  - **Delete failure:** an object-store delete that raises still commits `REJECTED` and logs only the class name (caplog). No object key or file name appears in any record.
  - **Unchanged behaviour:** the existing f65 tests (`test_scan_cancel.py`, `test_job_cancel.py`, `test_cancel_job_route.py`) and the sweeper and lease tests pass unchanged, except where an `ExpiredJob` fixture needs `requested_by`.
- **Renderer:**
  - **The controller:** a polled `FAILED` scan job ends in `failed` with `JOB_FAILED`;
  - **The upload controllers:** `document-upload-controller` and `document-revision-controller` create nothing after it;
  - **The view:** it shows the new message in the existing status region.

## Out of scope
- **A scan that `SUCCEEDED` with a `REJECTED` verdict.** The desktop then also reaches `ready` and creates a document over a rejected source. Note it as a follow-up; do not change it here.
- **Retrying a failed scan** or re-uploading from the same handle.
- **Other job kinds' hooks.** Only `source.scan` exists as a handler.
- **Contract changes and new public error codes.**

## Rules
- **One stack per issue:**
  - backend: `apps/backend`;
  - renderer: `apps/desktop/src/renderer`;
  - mock: `apps/desktop/dev`.
- **Backend gates:** ruff, mypy and pytest with Postgres. Concurrency tests use the existing patterns (`pg_blocking_pids` observer, `lock_timeout`, no sleeps).
- **Suggested order:**
  1. Backend: generalize the hook and settle `_fail` and `_revoke` (decisions 1–5).
  2. Backend: settle the sweeper's `FAILED` and `Cancel()` paths, with `ExpiredJob.requested_by` (decisions 2–4). This depends on 1.
  3. Renderer: failed scan ends the run as `failed` (decision 6).
  4. Mock: failing scan option (decision 7).

  Items 3 and 4 do not depend on the backend.
