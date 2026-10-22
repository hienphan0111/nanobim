# Intake brief: backend documents, upload pipeline and source download

This brief scopes one intake. Issue bodies may cite it (it is committed on the feature branch) and must also cite the PRD chapters and contracts named below.

## Goal
The desktop document pages (`apps/desktop/src/renderer/pages/project-documents*`, `document-detail*`, `document-download*`) run against the real backend.

All operations below are `SCHEMA_BASELINE` in `docs/prd/contracts/operation-catalog.csv`: `createUploadIntent`, `finalizeUpload`, `listDocuments`, `getDocument`, `createDocument`, `createDocumentRevision`, `getSourceDownload` and `getDocumentPages`. Implement them as `openapi.yaml` and the schemas define, and lock no new contract. BE-GAP-10 (`currentRevisionId`) is already in `design-document.json`.

PRD: `04_Du_lieu_va_versioning.md` (file pipeline: "Upload intent → signed upload scoped → checksum/finalize → QUARANTINED → scan/parse → READY hoặc REJECTED", download TTL 5 minutes), `07_Du_an_tai_lieu_cong_tac.md` (documents, revisions), `14_Security_settings_van_hanh.md` (threat boundary), `18_Decisions_risks_migration.md` DEC2-16 (RustFS, S3 API).

## Existing backend to reuse
- `infra/object_store_s3.py` + `object_store_memory.py` (`put`, `get`, `delete`, `list`).
- **Patterns to follow:**
  - jobs, leases and worker (`app/jobs.py`, `worker/`);
  - `append_event`;
  - audit;
  - lock-then-recheck authorization (as in `manageMembers`, `createIssue`, `saveSettings`);
  - Idempotency-Key, If-Match and keyset paging on `(created_at, id)`.
- Migrations continue after the current head (check `versions/`).

## Decisions (taken for this intake; confirm or edit before running)
1. **Signed upload.**
   - `createUploadIntent` (`member.write`, Idempotency-Key) returns a presigned S3 `PUT` URL with a TTL of 15 minutes.
   - **Object key:** `t/{tenantId}/p/{projectId}/u/{uploadId}`, with no file name or other user data in the key.
   - **`requiredHeaders`:** `Content-Type` and `x-amz-checksum-sha256` (base64 of the declared sha256), so the store rejects wrong bytes.
   - **`maxSizeBytes`:** set per `purpose` from config, default 200 MiB. A declared size over the limit gets 422.
   - **Upload host:** presigned URLs use `NANOBIM_S3_PUBLIC_ENDPOINT`. If it is unset, the internal endpoint is used. Inside compose the API reaches `rustfs:9000`, while the desktop reaches `localhost:9000`, the same split as the Keycloak issuer. Wire it in `deploy/compose.yaml` and `.env.example`.
2. **Finalize.**
   - `finalizeUpload` (`member.write`, Idempotency-Key) checks that the object exists and that its size and sha256 equal both the intent and the request. On any mismatch it returns 409 and deletes the object.
   - It then creates the asset and its source revision in `QUARANTINED`, and enqueues a scan job in the same transaction. The response is `uploaded-asset` with `jobId`.
   - An expired or already-finalized intent gets a typed 409.
3. **Scan job** (worker, uses the existing lease/fencing pattern):
   - **Checks:** extension and content sniffing (magic bytes) against an allowlist per `purpose`, plus size, and macros are never executed. The result is `READY` or `REJECTED` with a reason code.
   - **Event:** on READY it appends `source.ready` through `append_event`.
   - **PDFs:** for a PDF it also extracts the page manifest (count, width/height in points, rotation) with `pypdf` (a new dependency, pure Python, lock it in `uv.lock`).
   - **Antivirus:** out of scope. Leave a `shortcut:` comment that READY means "type/size checked, not malware-scanned", and that an AV engine is an OPS decision.
4. **Download.** `getSourceDownload` (`project.read`) works only for a READY source revision; any other state gets a typed 409. It returns a presigned `GET` URL with a TTL of 5 minutes and the sha256. Nothing is readable before READY.
5. **Documents.**
   - **`createDocument`** (`member.write`): creates the document with its first revision.
   - **`createDocumentRevision`** (`member.write`): `assetId` must be a READY asset of the same project and tenant. `revisionLabel` is unique per document, and a duplicate gets a typed 409 detected through the constraint.
   - **`currentRevisionId`:** it moves to the newest revision in the same transaction, and the document's `revision` bumps (ETag).
   - **`externalUrl`:** stored as a link only and never fetched (PRD 04: "không tự tải vì user chỉ đăng ký link"). It must use the `https` scheme.
   - **Lists and reads:** `listDocuments` and `getDocument` need `project.read` and use keyset paging. `getDocumentPages` (`project.read`) returns the manifest, and `pages: []` for a non-PDF.
6. **Audit and events.** Every mutation writes audit, and no file content or URL is ever written to logs or audit (SEC-10).

## Out of scope
- **The desktop upload flow:** BE-GAP-05, the `assets.upload` bridge method, is not locked. It comes in a later client intake.
- **The PDF viewer:** DEC2-15.
- **References, knowledge and family/CAD processing beyond the scan:** later intakes.

## Rules
- Backend only (`apps/backend`, `deploy/`). Responses validate against the contract registry (PY-7). Tests run on real PostgreSQL, and use the in-memory or moto object store for S3. No test depends on the wall clock.
- **Suggested order:**
  1. Object store: presign and head support, plus the public endpoint setting.
  2. Upload intent.
  3. Finalize and the scan job.
  4. Download.
  5. Documents and revisions.
  6. Pages.
