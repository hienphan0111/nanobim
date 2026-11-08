# Intake brief: attach a captured viewpoint to a new issue (P2/P3, R2-ISSUE-01 and the server part of R2-REVIT-06)

This brief scopes one intake. Issue bodies may cite it (it is committed on the feature branch) and must also cite the PRD and contracts named below.

## Goal
After a capture (f77) on the Model check page, the reviewer presses **"Tạo issue từ ảnh này"** (create an issue from this capture) and fills in the usual issue fields. The app then:
1. uploads the PNG as `ISSUE_EVIDENCE`;
2. finalizes the upload;
3. creates an immutable server **viewpoint**;
4. creates the issue with `source.kind: "MODEL"`, the model's `bindingId` and that `viewpointId`.

The issue detail panel then shows the image, once the scan has made it `READY`.

Out of scope: focusing from the issue page, findings, document sources and manual image uploads.

PRD:
- `06_Revit_MCP_va_thao_tac.md` § Capture và focus, step 2: "Upload ảnh READY; lưu Viewpoint immutable và issue source refs. Target có viewUniqueId, sheetUniqueId?/viewportUniqueId?, camera hoặc bbox, element occurrence refs, document version." (upload the image until READY; store an immutable Viewpoint and the issue source refs)
- `06` line 42: "Screenshot upload tay không có mapping tự động." (a manually uploaded screenshot has no automatic mapping). This feature only attaches Revit captures.
- `19_Requirements.md` § R2-ISSUE-01:
  - the reviewer creates title, description, source, severity, assignee and due date; a review source has an image, a general one may not;
  - **Mandatory failure cases:** an assignee outside the project, a source of the wrong revision, or a review source missing its image is blocked.
  - Contract `IssueCreate`, fixture `F-SYN-ISSUE-CREATE`.
- `19_Requirements.md` § R2-ISSUE-06: thumbnail, list and detail keep the captured source; the target is never derived from the pixels of an attached image. Contract `IssueViewpointReference`.
- `19_Requirements.md` § R2-REVIT-06: the screenshot checksum and the capture metadata belong to the same document and epoch. The server keeps the agent's SHA-256 and checks it against the upload.
- `22_Electron_desktop_va_IPC.md` line 47: images travel by stream or asset handle, never as base64 over IPC. Presigned URLs stay in main (as in `apps/desktop/src/main/export-handler.ts` and `upload-handler.ts`).

Contracts today:
- `openapi.yaml`:
  - `createIssue` takes `issue-create.json` with `source {kind, snapshotId?, bindingId?, documentRevisionId?, pageIndex?}`, `viewpointId?` and `findingId?`;
  - `issue.json` has **no** `viewpointId`;
  - there is **no** server viewpoint route;
  - `createUploadIntent`/`finalizeUpload` → `uploaded-asset.json` `{assetId, sourceRevisionId, sha256, state, jobId}`;
  - `getSourceDownload` → `download-grant.json` (READY revisions only).
- `desktop-bridge.json`:
  - `assets.upload {projectId, handleId, purpose}` → `{uploadId, sha256, sizeBytes}`, which needs a picked file handle;
  - `local.getViewpointImage` (f77) → `viewpoint-image.json` with an `app://mach-bim/__viewpoint-image/<uuid>` URL.
- `viewpoint.json`:
  - required: `id`, `imageRevisionId`, `imageSha256`, `capturedAt` and `sourceKind`;
  - `target` requires `context`, `viewUniqueId` and `elementUniqueIds`.

## Facts the design relies on (verified in code)
- `apps/backend/src/nanobim_backend/app/issues.py` (`create_issue`, around line 200) returns 422 `ISSUE_SOURCE_UNAVAILABLE` for any non-GENERAL source and for any `viewpointId` or `findingId`.
- `apps/backend/src/nanobim_backend/domain/uploads.py` has no `ALLOWED_TYPES` entry for `ISSUE_EVIDENCE`, so its intent fails with `UPLOAD_PURPOSE_UNSUPPORTED`. `_IMAGES` (png/jpeg) and `MAGIC_SIGNATURES` already exist.
- `finalize_upload` creates an asset and a `QUARANTINED` revision, then queues `source.scan` (`app/source_scan.py`), which checks the allowlist, the size and the magic bytes → `READY` or `REJECTED`.
- `app/sources.py` `get_source_download` serves only READY revisions (`SOURCE_NOT_READY`). The presigned GET is a bearer credential and is never logged.
- `app/models.py` holds model bindings per project, and issue rows already have a `source_binding_id` column (migration `0013_issues.py`). The newest migration is `0026`.
- `apps/desktop/src/main/upload-handler.ts` (`createAssetsUploadHandler`) does intent + PUT for a picked file. The main-side f77/#485 code reads the agent's image chunks, verifies the SHA-256 and registers app:// assets (`ViewpointImageAssets`).
- In the renderer:
  - `IssueCreateForm`/`IssueCreateController` (`pages/issue-create*.ts(x)`) post GENERAL issues and are mounted from `issue-list.tsx`;
  - `IssueDetailPanel` (`pages/issue-detail.tsx`) shows `source.kind`;
  - the capture UI is `pages/capture-section.tsx` with `capture-controller.ts`.

## Decisions (taken for this intake; confirm or edit before running)
1. **Contract changes, all in one issue. A maintainer SCOPE-2 exception covers `docs/prd/contracts/**`, `docs/prd/manifest.json` and `docs/prd/validation/**`, following the precedent of #395, #401, #417, #425, #436, #445, #475 and #490.**
   - **`openapi.yaml`:**
     - `createViewpoint`: `POST /projects/{projectId}/viewpoints`, phase P3, `Idempotency-Key` required. The request is a new `viewpoint-create.json`:
       ```
       { imageRevisionId: uuid, imageSha256: ^[a-f0-9]{64}$, capturedAt: date-time,
         sourceKind: const "REVIT_CAPTURE",
         target: <viewpoint.json target, same shape> }
       ```
       The result is `viewpoint.json` (201).
     - `getViewpoint`: `GET /projects/{projectId}/viewpoints/{viewpointId}` → `viewpoint.json`.
     - Error codes in the descriptions:
       - 422 `VIEWPOINT_IMAGE_INVALID`: the revision is not in the project, not `ISSUE_EVIDENCE`, not `image/png`, `REJECTED`, or its SHA-256 differs;
       - 422 `VIEWPOINT_BINDING_INVALID`: `target.context.bindingId` is not a binding of the project;
       - 404 for an unknown viewpoint.
   - **`issue.json`:** add optional `viewpointId: uuid`, returned whenever the issue has one. `issue-list.json` items follow, through the `$ref`.
   - **`desktop-bridge.json`:**
     - `shared.createViewpoint` and `shared.getViewpoint`, mapped to the new routes.
     - Two desktop methods (target `desktop`, route null):
       - `assets.uploadViewpointImage {projectId, viewpointId}`, where `viewpointId` is the **local** capture id. Its result has the same shape as `assets.upload`: `{uploadId, sha256, sizeBytes}`.
       - `assets.getViewpointImage {projectId, viewpointId}`, where `viewpointId` is the **server** id. Its result is `viewpoint-image.json`.
     - All four entries are phase P3, status `SCHEMA_BASELINE_NOT_IMPLEMENTED`.
   - Add the examples, including a negative `viewpoint-create.json` example (wrong `sourceKind`).
   - Regenerate the bundled and generated artifacts and the manifest hashes with the repo's existing scripts.
   - **All bridge entries keep `SCHEMA_BASELINE_NOT_IMPLEMENTED`; never change a status.**
2. **Backend uploads:** add `ISSUE_EVIDENCE` → `_IMAGES` to `ALLOWED_TYPES`, with a purpose limit of **20 MiB** through the existing `max_bytes_for`. The scan job then makes these images READY or REJECTED with no new code. Add a test that a PNG `ISSUE_EVIDENCE` upload goes READY and a renamed PDF goes REJECTED.
3. **Backend viewpoints:**
   - **Schema:** migration `0027_viewpoints`. Table `viewpoints` holds:
     - `id`, `tenant_id`, `project_id`;
     - `image_revision_id` (FK to the source revision), `image_sha256`;
     - `captured_at`, `source_kind`;
     - `target` (JSONB, the exact posted object);
     - `binding_id` (copied from `target.context.bindingId`);
     - `created_by` and `created_at`.

     Rows are never updated or deleted.
   - **`createViewpoint`:**
     - **Authorization:** the caller needs the capability that `createIssue` needs (issue create), on the current resource boundary.
     - **Checks, in order:**
       1. schema → 422;
       2. the revision belongs to the project, its asset purpose is `ISSUE_EVIDENCE`, its MIME type is `image/png`, its state is not `REJECTED`, and its stored SHA-256 equals `imageSha256` → else `VIEWPOINT_IMAGE_INVALID`;
       3. `target.context.bindingId` is a binding of the project → else `VIEWPOINT_BINDING_INVALID`.
     - **Idempotency:** as for the other create routes (same key and payload → same row, different payload → 409).
     - **Audit:** an audit record `viewpoint.created`.
     - **Revision state:** a `QUARANTINED` or `PROCESSING` revision is accepted. The image becomes readable only after READY.
   - **`getViewpoint`:** read permission on the project; another project's id → 404.
4. **Backend `createIssue`:**
   - Accept `source.kind: "MODEL"` when:
     - `source.bindingId` is a binding of the project;
     - `viewpointId` is present, is a viewpoint of the project, and has `binding_id == source.bindingId`;
     - `snapshotId` is absent (server snapshots do not exist yet).
   - **Store** `source_binding_id` and a new nullable `issues.viewpoint_id` column (migration `0028`, FK to `viewpoints`).
   - **Errors:**
     - a MODEL source without `viewpointId` → 422 `/body/viewpointId` (R2-ISSUE-01: a review source has an image);
     - a wrong binding or another project's viewpoint → 422 `ISSUE_SOURCE_UNAVAILABLE`, with the field path;
     - `snapshotId` → 422;
     - `findingId` stays 422.
   - A GENERAL issue may carry a `viewpointId`; it is checked the same way.
   - **DOCUMENT** sources stay 422.
   - `getIssue`/`listIssues` return `viewpointId`. The issue events and audit records name the viewpoint id.
5. **Desktop main:**
   - **`assets.uploadViewpointImage`:**
     - reads the local capture through `agent.readViewpointImage` chunks with the existing #485 assembler and SHA check (no new agent method);
     - then calls `createUploadIntent` with `{fileName: "viewpoint-<localId>.png", mimeType: "image/png", sizeBytes, sha256, purpose: "ISSUE_EVIDENCE"}`;
     - then PUTs the bytes to the presigned URL, reusing the PUT path of `upload-handler.ts` (no Authorization header, `redirect: "error"`, `credentials: "omit"`).

     The URL never reaches the renderer or a log. The deadline follows the upload handler's. An agent `NOT_FOUND` (expired capture) passes through as `NOT_FOUND`.
   - **`assets.getViewpointImage`:**
     - calls `getViewpoint`, then `getSourceDownload(imageRevisionId)`;
     - fetches the GET (at most 20 MiB, PNG signature, SHA-256 equal to `imageSha256`), then registers the bytes in the existing `ViewpointImageAssets` and returns `viewpoint-image.json` with its `app://` URL.
     - `SOURCE_NOT_READY` passes through. A hash or signature mismatch gives `INVALID` and keeps nothing.
   - `shared.createViewpoint` and `shared.getViewpoint` go through the existing backend forwarder. The renderer never sets `Idempotency-Key` (API-8); main derives it from `intentId`.
6. **Renderer: create an issue from a capture.**
   - Under a shown capture, the "Chụp view" section gets a **"Tạo issue từ ảnh này"** button. It opens an inline form inside the section. The form reuses `IssueCreateForm` and its controller, extended with an optional fixed source, and keeps its fields, validation and assignee picker.
   - The form shows the capture thumbnail (the existing `app://` URL) and "Nguồn: model {name}, view {view name}" (source: model {name}, view {view name}).
   - **On submit,** a new pure `issue-from-capture-controller.ts` runs four steps in order:
     1. `assets.uploadViewpointImage`;
     2. `shared.finalizeUpload` with the returned `sha256`/`sizeBytes`;
     3. `shared.createViewpoint`, with `imageRevisionId: <sourceRevisionId>`, the local viewpoint's `imageSha256`, `capturedAt` and `target` **verbatim**, and `sourceKind: "REVIT_CAPTURE"`;
     4. `shared.createIssue` with `source: {kind: "MODEL", bindingId: <target.context.bindingId>}` and `viewpointId: <server id>`.

     Each step has its own intentId. A failure keeps the completed steps' results, and **"Thử lại"** (retry) resumes from the failed step with the same intentIds, so nothing is uploaded or created twice. A model change, project change or new capture drops the run (generation token).
   - **Progress text:**
     - "Đang tải ảnh lên…" (uploading the image)
     - "Đang lưu viewpoint…" (saving the viewpoint)
     - "Đang tạo issue…" (creating the issue)
   - **Success:** "Đã tạo issue {title}." (created issue {title}) with a link that opens it in the issue list.
   - **Error messages** (new `issue-from-capture-messages.ts`, Vietnamese, house tone):
     - `NOT_FOUND` on the upload: "Ảnh chụp đã hết hạn. Chụp lại." (the capture expired; capture again)
     - `VIEWPOINT_IMAGE_INVALID`: "Ảnh tải lên không khớp ảnh đã chụp. Chụp lại." (the uploaded image does not match the capture; capture again)
     - `VIEWPOINT_BINDING_INVALID` and `ISSUE_SOURCE_UNAVAILABLE`: "Model này chưa gắn với dự án trên máy chủ." (this model is not bound to the project on the server)
     - the others reuse the f71 issue-create texts.
   - **Issue detail panel:** when `issue.viewpointId` is set, show the image through `assets.getViewpointImage`, with `alt` "Ảnh chụp đính kèm issue" (capture attached to the issue).
     - `SOURCE_NOT_READY`: "Ảnh đang được kiểm tra. Mở lại sau ít phút." (the image is being checked; reopen in a few minutes), with a "Tải lại ảnh" (reload image) button.
     - Other errors: "Không tải được ảnh." (could not load the image)
     - The image is never used to derive a target.
   - **Accessibility:** progress and results are announced once in a live region, and every control has a label.
7. **Out of scope:**
   - focusing from the issue detail page;
   - list thumbnails;
   - manual image upload as a viewpoint (`MANUAL_UPLOAD`) and `DOCUMENT_CROP`;
   - `snapshotId` and findings;
   - deleting viewpoints or retention;
   - attaching an existing issue to a capture;
   - offline queueing.

## Suggested issues
1. **Contracts** (decision 1), with the SCOPE-2 exception comment. Acceptance:
   - the schemas validate their examples, including the negative one;
   - the manifest and generated artifacts are current;
   - every bridge entry has status `SCHEMA_BASELINE_NOT_IMPLEMENTED`.

   Independent.
2. **Backend: `ISSUE_EVIDENCE` image uploads** (decision 2). Independent of 1.
3. **Backend: the viewpoints table, `createViewpoint` and `getViewpoint`** (decision 3). Tests:
   - each 422 in order;
   - a QUARANTINED revision is accepted;
   - a REJECTED one, a PDF revision or a wrong SHA-256 is refused;
   - another project's binding is refused;
   - idempotent replay and the 409 conflict;
   - another project's 404;
   - authorization;
   - the audit record.

   Depends on 1 and 2.
4. **Backend: `createIssue` with a MODEL source and `viewpointId`**, plus `viewpointId` on get and list (decision 4). Tests:
   - each 422 case;
   - the stored `viewpoint_id`;
   - list and get include it;
   - GENERAL with a viewpoint;
   - DOCUMENT and `findingId` stay 422.

   Depends on 3.
5. **Main: `assets.uploadViewpointImage`** (decision 5). Tests:
   - the bytes PUT equal the assembled chunks;
   - the SHA check;
   - no Authorization header on the PUT;
   - the URL is never logged;
   - an expired capture gives `NOT_FOUND`.

   Depends on 1.
6. **Main: `assets.getViewpointImage`** and the forwarding of `shared.createViewpoint`/`shared.getViewpoint` (decision 5). Tests:
   - the hash or signature mismatch keeps nothing;
   - `SOURCE_NOT_READY` passes through;
   - the size cap;
   - the `app://` asset served with the f77 headers.

   Depends on 1.
7. **Renderer: `issue-from-capture-controller.ts` and messages** (decision 6). Tests:
   - the four calls in order with verbatim bodies;
   - retry resumes from the failed step with the same intentIds;
   - no `Idempotency-Key` from the renderer;
   - the generation drop;
   - each error message.

   Depends on 5 and 6.
8. **Renderer: the "Tạo issue từ ảnh này" form** in the capture section, reusing `IssueCreateForm` (decision 6). Tests:
   - shown only with a capture;
   - the source line and thumbnail;
   - the progress texts;
   - success with the link;
   - the live region announces once.

   Depends on 7.
9. **Renderer: the issue detail image** (decision 6). Tests:
   - the image shown when `viewpointId` is set;
   - hidden without one;
   - the not-ready text with reload;
   - the error text.

   Depends on 6.
10. **End-to-end backend test:**
    1. upload a PNG `ISSUE_EVIDENCE`;
    2. finalize it;
    3. create the viewpoint while QUARANTINED;
    4. create the MODEL issue;
    5. run the scan → READY;
    6. `getSourceDownload` works, and `getIssue` returns `viewpointId`.

    Also: a tampered upload is refused at `createViewpoint`. Depends on 2, 3 and 4.
