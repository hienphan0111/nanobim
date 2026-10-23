# Intake brief: finish the document flow (BE-GAP-11, BE-GAP-05)

This brief scopes one intake. Issue bodies may cite it (it is committed on the feature branch) and must also cite the PRD and contracts named below.

## Goal
On the desktop, a user picks a file, uploads it and sees it as a document, and can add a new revision to an existing document. The backend upload pipeline, the documents API and `assets.pick` already exist. Two contract gaps block this.

PRD: `23_Backend_Python_va_web_ve_sau.md` (the BE-GAP table: row BE-GAP-05, plus a new row BE-GAP-11), `22_Electron_desktop_va_IPC.md` (main-only secrets, file handles), `04_Du_lieu_va_versioning.md` (file pipeline, ETag), `07_Du_an_tai_lieu_cong_tac.md` (revisions).

## Decisions (taken for this intake; confirm or edit before running)
1. **BE-GAP-11: `createDocumentRevision` names no target document.** The body of `POST /projects/{projectId}/document-revisions` has no `documentId`. Its description requires an ETag, but no `If-Match` parameter exists.
   - **Lock:** `document-revision-create.json` gains a required `documentId` (uuid), and the operation gains a required `If-Match` header parameter (the document ETag). The path stays the same.
   - **Breaking change:** both edits are breaking request-side changes. They are allowed because `createDocumentRevision` has no implementation and no caller. Its bridge status is `SCHEMA_BASELINE_NOT_IMPLEMENTED`, and the renderer never calls it; grep to confirm.
   - **Baseline:** `contract-baseline.json` is regenerated in the same PR, and the PR says why.
2. **BE-GAP-05: the main process does the whole byte transfer.** `assets.pick` returns no sha256, so the renderer cannot build an upload intent, and it must never see a presigned URL.
   - **New bridge method `assets.upload`** (target `desktop`):
     - **Payload:** `{projectId, handleId, purpose}`, where `purpose` is the `upload-intent.json` enum.
     - **Result:** `{uploadId, sha256, sizeBytes}`.
   - **Main does, in order:**
     1. resolve the handle for this renderer session, and reject an expired or foreign handle;
     2. stream the file to compute its sha256 and size;
     3. call backend `createUploadIntent` with a fresh `Idempotency-Key`;
     4. PUT the bytes to `uploadUrl` with exactly `requiredHeaders`, streaming them.
   - **Upload URL rules:** the URL must be `https`, or `http` only on `localhost`/`127.0.0.1` for dev. It is never logged and never returned.
   - **Next step:** the renderer then calls `shared.finalizeUpload`.
   - **Typed errors** (bridge error map):
     - `UPLOAD_HANDLE_INVALID`
     - `UPLOAD_FILE_CHANGED`: size or sha256 changed while reading
     - `UPLOAD_REJECTED`: a backend 4xx, passing its code through
     - `UPLOAD_TRANSPORT_FAILED`: network or 5xx; the renderer may retry, which starts a new intent
   - **`shared.createUploadIntent`** is no longer renderer-callable: it is removed from `enabledMethods`, because its result carries the presigned URL. It stays in the HTTP contract.
   - **PRD ch.23:** the BE-GAP-05 row is marked locked with this shape. The row's earlier proposal `{fileHandle, uploadIntentId}` is replaced, because the renderer has no sha256. Add the BE-GAP-11 row, marked locked.

## Issue 1: contract lock (do this first, alone)
- **Schemas and bridge:** `document-revision-create.json`, the `openapi.yaml` If-Match parameter, and `assets.upload` in `desktop-bridge.json` with its error codes.
- **Derived contract files:** examples, the bundled files, `counts.json`, `manifest.json` hashes and `validate_package.py`.
- **Generated code:** regenerated `packages/contracts` TS, and regenerated `contract-baseline.json`.
- **PRD:** the ch.23 rows above.

## Issue 2: backend `createDocumentRevision`
- **Request:** `member.write`, Idempotency-Key, and `If-Match` on the document. Missing gives 428, stale gives 409 with `currentRevision`.
- **Locking (PY-9):** lock-then-decide. Lock the project, then the document row, then the caller membership and user. `assetId` must be a READY source of the same tenant and project, with ownership enforced by composite foreign keys (DATA-11).
- **`revisionLabel`:** unique per document. A duplicate gives a typed 409, detected through the constraint.
- **Effect:** in the same transaction, `currentRevisionId` moves to the new revision, the document `revision` bumps, and audit is written.
- **`externalUrl`:** if present, it must be `https`. It is stored only and never fetched.
- **Tests:** real PostgreSQL concurrency tests, following the existing pattern (`pg_blocking_pids`, deadlines, no sleeps).

## Issue 3: desktop main `assets.upload`
- Implement the handler from decision 2 in `apps/desktop/src/main`.
- **Streaming:** use `net.fetch` streaming for the PUT and the file stream for hashing, so the whole file is never buffered.
- **Lifetime:** cancel on renderer session end or sign-out.
- **Tests:** the handle checks, a file changed mid-read, the URL rule, the `requiredHeaders` passthrough, error mapping, and that no URL appears in results or logs.
- **Enabled methods:** remove `shared.createUploadIntent` from the renderer's enabled methods.

## Issue 4: desktop renderer upload and new revision
- **Upload:** an "upload document" action on the project documents page runs pick → `assets.upload` → `finalizeUpload` → `createDocument` once the source is READY.
  - Follow the `source.ready` event, or poll `getJob` until it ends.
  - Show progress and typed errors.
- **New revision:** a "new revision" action on the document detail page does the same, ending in `createDocumentRevision` with the document ETag. A 409 makes the page reload.
- **Messages:** Vietnamese messages in the page message files. Accessibility follows the existing pages.

## Rules
- One stack per issue: issue 1 contracts and PRD, issue 2 `apps/backend`, issues 3–4 `apps/desktop`.
- **Dependencies:** issues 2–4 depend on issue 1, and issue 4 depends on issues 2 and 3.
