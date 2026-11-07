# Intake brief: capture the active Revit view as a viewpoint (P3, local part of R2-REVIT-06)

This brief scopes one intake. Issue bodies may cite it (it is committed on the feature branch) and must also cite the PRD and contracts named below.

## Goal
Make `local.captureViewpoint` work end to end, from the desktop to the agent, the add-in and back. The user picks a bound model that is open in Revit and presses **"Chụp view"** (capture view) on the Model check page. They get an immutable **viewpoint**, which is:
- a PNG of the active view;
- its SHA-256;
- the view UniqueId;
- the camera, for 3D views;
- the selected element UniqueIds;
- all of these captured inside **one epoch** of the document.

The page shows the image and its metadata. Upload, attaching the viewpoint to an issue, and focus (R2-REVIT-07/08) are later features. This feature only produces and shows a trustworthy local capture.

PRD:
- `06_Revit_MCP_va_thao_tac.md` § Capture và focus, step 1: "Adapter xác minh active document, target và epoch; capture ảnh và metadata trong cùng observation window. Nếu context đổi, bỏ cả kết quả." (the adapter checks the active document, target and epoch; the image and metadata are captured in the same observation window; if the context changes, the whole result is dropped). Step 2, upload and persistence, is **out of scope**.
- `06` line ~113: a hash mismatch blocks snapshot, capture, focus and write. The existing handshake gate already covers this; capture must sit behind the same gate as snapshot.
- `19_Requirements.md` § R2-REVIT-06:
  - **Pass:** the screenshot checksum and capture metadata match the same document and epoch.
  - **Mandatory failure case:** a file or version change during capture is rejected, and an image is never paired with another target.
  - Fixture `F-RVT-CAPTURE`.
- `19_Requirements.md` § R2-REVIT-02: all Revit API calls go through a valid `ExternalEvent`, and no live Revit object crosses the pipe.
- `22_Electron_desktop_va_IPC.md`: the renderer uses only the typed bridge.

Contracts today:
- `desktop-bridge.json`: `local.captureViewpoint`, route `POST /projects/{projectId}/viewpoints`, request `capture-request.json`, result `viewpoint.json`, status `SCHEMA_BASELINE_NOT_IMPLEMENTED`.
- `addin-channel-work.json`: `work.kind` is `const "snapshot.read"`.
- `addin-channel-documents.json` and `open-document-list.json`: no view information.
- `agent-channel-reply.json` description: the error codes.

## Facts the design relies on (verified in code)
- The renderer cannot know the active view today. Contexts and open documents carry no view id, but `capture-request.json` requires `viewUniqueId` (minLength 1).
- `revit-addin/src/NanoBIM.RevitAddin.Shared/DocumentEvents.cs` already handles `ViewActivated` and calls `_tracker.SetActive(...)`.
- f74's snapshot path is the pattern to copy:
  - the agent side: `agent/src/NanoBIM.Agent/Methods/SnapshotMethods.cs` and `Work/AdapterWorkQueue.cs`;
  - the add-in side: `revit-addin/src/NanoBIM.RevitAddin.Core/Work/WorkItemParser.cs`, `WorkPoller`, `RevitWorkQueue`, and `Shared/SnapshotEventHandler.cs` + `RevitSnapshotReader.cs`;
  - main: `apps/desktop/src/main/agent-link.ts`, `local-forwarder.ts` and `dispatcher.ts`.
- `apps/desktop/src/main/agent-link.ts` uses `LOCAL_DEADLINE_MS = 5_000` for local methods. That is too short for an image export.
- `HelloHandler.SupportedCapabilities` lists the implemented local methods.

## Decisions (taken for this intake; confirm or edit before running)
1. **Contract changes, all in one issue. A maintainer SCOPE-2 exception covers `docs/prd/contracts/**`, `docs/prd/manifest.json` and `docs/prd/validation/**`, following the precedent of #395, #401, #417, #425, #436 and #445.**
   - **`addin-channel-documents.json` and `open-document-list.json`:** each document entry gains an optional `activeView: {uniqueId: string (minLength 1), name: string, viewType: string}`. It is present only for the document that is active in its Revit window and only when that view can be captured; it is absent otherwise. Update the examples.
   - **`addin-channel-work.json`:** `work` becomes a `oneOf` of `null`, the existing `snapshot.read` item, and a new item:
     ```
     { workId: uuid, kind: const "viewpoint.capture", documentKey, epoch, viewUniqueId (minLength 1),
       elementRefs: string[] (maxItems 1000) | null,   // null = use the current selection
       outputDirectory: string (minLength 1),           // absolute, created by the agent, empty
       limits: { maxPixels: const 2048, maxBytes: const 8388608, maxElementRefs: const 1000 } }
     ```
     Update the description, which now names both kinds.
   - **New `addin-channel-capture-result.json`:** the payload of the add-in request `adapter.captureResult`, whose reply result is `{}`:
     ```
     { workId: uuid, status: "CAPTURED" | "FAILED",
       failureCode?: "STALE" | "DOCUMENT_CLOSED" | "DOCUMENT_NOT_ACTIVE" | "VIEW_NOT_ACTIVE" | "VIEW_NOT_CAPTURABLE" | "EXPORT_FAILED" | "TOO_LARGE",
       documentKey, epochStart: int, epochEnd: int, viewUniqueId,
       fileName?: string,            // the single PNG written into outputDirectory, CAPTURED only
       widthPx?: int, heightPx?: int,
       camera?: <same object as viewpoint.json target.camera> | null,
       elementUniqueIds: string[] (maxItems 1000) }
     ```
     `failureCode` is required if and only if the status is `FAILED`; `fileName`, `widthPx` and `heightPx` are required if and only if it is `CAPTURED`. Express this with `if`/`then` or `oneOf`, plus a positive and a negative example.
   - **New local operation `getViewpointImage`:** `GET /projects/{projectId}/viewpoints/{viewpointId}/image`, bridge method `local.getViewpointImage`, phase P3, status `SCHEMA_BASELINE_NOT_IMPLEMENTED` like every other entry. Its result is a new `viewpoint-image.json`:
     `{viewpointId: uuid, mediaType: const "image/png", sha256: ^[a-f0-9]{64}$, byteLength: int ≤ 8388608, dataBase64: string (maxLength 11184812)}`.
   - **`agent-channel-reply.json` description:** add a sentence. The capture methods (`local.captureViewpoint`, `local.getViewpointImage`) reuse:
     - `SNAPSHOT_STALE` (the epoch differs from `expectedContext.epoch`, or changed during the capture; no image is kept);
     - `CONTEXT_MISMATCH` (no matching context, the document is not active, or `viewUniqueId` is not the active view);
     - `REVIT_BUSY`, `SCOPE_UNSUPPORTED`, `DEADLINE_EXCEEDED`, `NOT_FOUND`, `IDEMPOTENCY_CONFLICT`, `INVALID_REQUEST`, `LOCAL_HANDSHAKE_REQUIRED` and `DEVICE_NOT_ENROLLED`;

     and add `CAPTURE_FAILED` (the add-in could not export the view: not capturable, export error or too large; not retryable).
   - Regenerate the bundled and generated artifacts and the manifest hashes with the repo's existing scripts.
   - **All bridge entries keep `SCHEMA_BASELINE_NOT_IMPLEMENTED`; never change a status.**
2. **Scope and elements.** `capture-request.json` `scope.kind` decides `elementUniqueIds`:
   - `SELECTED_ELEMENTS`: the current selection in the active document, at most 1 000 (more → `CAPTURE_FAILED`/`TOO_LARGE`);
   - `EXPLICIT_IDS`: `scope.elementRefs`, deduped, 1..1 000. Ids not found in the document are dropped and listed nowhere else;
   - `ACTIVE_VIEW`: `[]`;
   - any other kind or `includeLinks: true`: `SCOPE_UNSUPPORTED`.

   `scope.scopeHash` follows the canonical rule from `snapshot-request.json`, and the agent checks it exactly like `startSnapshot`.
3. **Active view only.** The capture is always of the active view of the active document. A `viewUniqueId` that differs from the active view at queue time or at capture time gives `CONTEXT_MISMATCH` or `VIEW_NOT_ACTIVE` respectively. The agent never asks the add-in to open, switch or export another view.
4. **Add-in Core** (pure and testable, like `SnapshotJob`):
   - `WorkItemParser` accepts `viewpoint.capture`.
   - A new `CaptureJob` runs on the Revit queue with an injected `IViewCapturer`. In order, it:
     1. checks the document, the active state, the active view and the epoch;
     2. calls the capturer;
     3. re-checks the document and the epoch.

     Any change gives `FAILED` `STALE` (or the matching code), and the job deletes any file it wrote. It replies with `adapter.captureResult`.
   - The document tracker records the active view on `ViewActivated` and on document activation, and the documents report carries `activeView`.
   - Generation fencing and session-loss invalidation work as for snapshot work.
   - An integration test like `SnapshotEndToEndTests` covers capture end to end with a fake capturer, including the epoch change during capture → STALE with no file left.
5. **Add-in Shell** (`Shared`, every lane): a `RevitViewCapturer` runs through the existing `ExternalEvent` dispatcher.
   - **Capturable views:** plan, ceiling, elevation, section, 3D, drafting and sheet views that are not templates. Others → `VIEW_NOT_CAPTURABLE`.
   - **Export:** `Document.ExportImage` with:
     - `ExportRange.SetOfViews` holding only the active view;
     - `ZoomType.FitToPage`, `FitDirection.Horizontal`, `PixelSize = 2048`;
     - `ImageFileType.PNG` for both file-type settings;
     - `FilePath = <outputDirectory>\capture`.

     Revit appends view names to the file name, so after the export the capturer takes **the single `.png` in `outputDirectory`**: zero or more than one file → `EXPORT_FAILED`. More than 8 MiB → `TOO_LARGE` (delete the file).
   - **Camera:** only for `View3D`. Use `GetOrientation()`, and convert internal feet to metres (`UnitUtils.ConvertFromInternalUnits(..., UnitTypeId.Meters)`) for `eye`; `forward` and `up` stay unit vectors. Set `coordinateSystem: "REVIT_INTERNAL"` and `unit: "m"`. Any other view → `null`.
   - **No transaction** and no model change. Selection reads use `UIDocument.Selection.GetElementIds()` and map to `UniqueId`.
6. **Agent:**
   - **`local.captureViewpoint`:** validation order as in `startSnapshot`:
     1. INVALID_REQUEST;
     2. LOCAL_HANDSHAKE_REQUIRED;
     3. DEVICE_NOT_ENROLLED;
     4. SCOPE_UNSUPPORTED;
     5. INVALID_REQUEST (`elementRefs`, `scopeHash`);
     6. CONTEXT_MISMATCH (no context);
     7. SNAPSHOT_STALE (epoch);
     8. CONTEXT_MISMATCH (not the active document, or `viewUniqueId` ≠ the reported `activeView.uniqueId`);
     9. REVIT_BUSY (the connection already has queued or running work).

     Then the agent:
     - creates an empty directory `<agent data dir>\captures\<workId>\`;
     - queues the work and pushes `adapter.workAvailable`;
     - **waits** for `adapter.captureResult`, for at most **20 s** (→ `DEADLINE_EXCEEDED`, and the directory is deleted).

     On `CAPTURED`, the agent:
     - checks that `fileName` is a bare file name in that directory, exists, is at most 8 MiB and starts with the PNG signature;
     - computes the SHA-256 itself;
     - builds a `viewpoint.json` with:
       - fresh `id` and `imageRevisionId`;
       - `sourceKind: "REVIT_CAPTURE"`;
       - `capturedAt` from the agent clock (UTC);
       - `target {context (the expectedContext, verbatim), viewUniqueId, elementUniqueIds, camera?}`.

     `FAILED` maps to `SNAPSHOT_STALE` for `STALE`, to `CONTEXT_MISMATCH` for the document and view codes, and to `CAPTURE_FAILED` for the others. Idempotency works like `startSnapshot`: a 64-key LRU per project, the same key with the same payload returns the same viewpoint, and the same key with a different payload gives `IDEMPOTENCY_CONFLICT`.
   - **Capture store:**
     - in memory, at most **20** viewpoints per agent, with a 24 h TTL; eviction deletes the files;
     - on agent start, `captures\` is purged;
     - add `// shortcut: local, in-memory viewpoints; upload to the server (READY image + immutable Viewpoint, 06 step 2) replaces this.`
   - **`local.getViewpointImage`:**
     - needs the same handshake and device checks;
     - an unknown or expired viewpoint → `NOT_FOUND`;
     - before answering it re-hashes the file, and a mismatch → `NOT_FOUND`, deleting the entry and logging an integrity error.
   - **`local.listOpenDocuments`** passes through `activeView`.
   - Add both methods to `SupportedCapabilities`.
7. **Main:** forward `local.captureViewpoint` with a new `CAPTURE_DEADLINE_MS = 25_000` and `local.getViewpointImage` with `IMAGE_DEADLINE_MS = 10_000`, through the existing forwarder and dispatcher. The renderer never sets `Idempotency-Key` (API-8); main derives it from `intentId` as for `startSnapshot`.
8. **Renderer: a "Chụp view" section on `ModelCheckPage`**, under the picker. Messages go in a new `capture-messages.ts`, Vietnamese, house tone.
   - **Shown when** a model is picked. Its `activeView` comes from the joined `listOpenDocuments` entry: show "View đang mở: {name}" (open view: {name}). Without `activeView`, show "Mở model này và một view trong Revit để chụp." (open this model and a view in Revit to capture) and disable the button.
   - **Scope:** "Kèm phần tử đang chọn" (include the selected elements) is a checkbox, default on. On means `SELECTED_ELEMENTS`, off means `ACTIVE_VIEW`. EXPLICIT_IDS is not offered in the UI.
   - **Pressing "Chụp view"** sends `captureViewpoint` with `{expectedContext: <picked context verbatim>, viewUniqueId: activeView.uniqueId, scope}`, with the scope hash computed by the f75 `snapshot-scope-hash.ts`. On success it then calls `getViewpointImage`.
   - **The result shows:**
     - the image (`<img>` from a `data:image/png;base64,` URL, with `alt` "Ảnh chụp view {name}" (capture of view {name}));
     - the capture time in the page timezone;
     - the view name;
     - the element count;
     - the first 12 characters of the SHA-256, with the full value in a title;
     - "Chưa lưu lên máy chủ." (not saved to the server).
   - **One capture at a time:** the button reads "Đang chụp…" (capturing) while busy. A generation token drops late replies after a model or project change, and the result is cleared on a model change.
   - **Error messages:**
     - `SNAPSHOT_STALE`: "Model đã thay đổi trong lúc chụp. Chụp lại." (the model changed while capturing; capture again)
     - `CONTEXT_MISMATCH`: "View hoặc model đang mở đã đổi. Chọn lại rồi chụp." (the open view or model changed; pick again, then capture)
     - `REVIT_BUSY`: reuse the f75 text;
     - `DEADLINE_EXCEEDED`: "Revit phản hồi quá lâu. Thử lại." (Revit took too long; try again)
     - `CAPTURE_FAILED`: "Không chụp được view này. Thử một view khác." (could not capture this view; try another view)
     - `NOT_FOUND` on the image: "Ảnh chụp đã hết hạn. Chụp lại." (the capture expired; capture again)
     - the others reuse the f71/f75 texts.
   - **Accessibility:** a live region announces the capture result once, and every control has a label.
9. **Out of scope:**
   - uploading the image and persisting viewpoints on the server;
   - attaching to issues;
   - `focusViewpoint`, reconciliation and the R2-REVIT-07/08 work;
   - sheet and viewport mapping (`sheetUniqueId`, `viewportUniqueId` are not set);
   - linked models;
   - choosing a non-active view;
   - an image size or format choice;
   - capturing from the rule-result rows.

## Suggested issues
1. **Contracts** (decision 1), with the SCOPE-2 exception comment. Acceptance:
   - the schemas validate their examples, including the negative capture-result example;
   - the manifest and generated artifacts are current;
   - every bridge entry, the new one included, has status `SCHEMA_BASELINE_NOT_IMPLEMENTED`.

   Independent.
2. **Add-in Core:** active-view tracking in the documents report, the `viewpoint.capture` parse, `CaptureJob` and `adapter.captureResult`, plus the end-to-end test with a fake capturer (decision 4). Depends on 1.
3. **Add-in Shell `RevitViewCapturer`** on the `ExternalEvent`, for every lane (decision 5). Unit tests where Revit types allow; otherwise keep the logic in Core and the Shell thin. Depends on 2.
4. **Agent: `activeView` passthrough in `listOpenDocuments`** and the documents ingest. Depends on 1.
5. **Agent: `local.captureViewpoint`** with the validation order, work queueing, the 20 s wait, file verification, SHA-256, the store, idempotency and the capabilities entry (decision 6). Tests:
   - each error in order;
   - the timeout deletes the directory;
   - a bad `fileName` (`..\x.png`) is rejected;
   - a non-PNG is rejected;
   - the idempotent replay and the conflict;
   - eviction deletes the files;
   - a disconnect during the wait fails the call.

   Depends on 1 and 4.
6. **Agent: `local.getViewpointImage`**, with the re-hash on read. Depends on 5.
7. **Main forwarding** of both methods with their deadlines (decision 7). Depends on 1.
8. **Renderer "Chụp view" section** and `capture-messages.ts` (decision 8). Tests:
   - hidden or disabled without `activeView`;
   - the request built verbatim, with the scope hash;
   - the image shown after `getViewpointImage`;
   - each error message;
   - the late reply dropped after a model change;
   - one capture at a time;
   - the live region announces once.

   Depends on 6 and 7.
9. **README:** extend `revit-addin/README.md` with "Chụp view trên Revit thật" (capturing a view on real Revit):
   - open a bound model and a 3D view, select two elements, press "Chụp view", and expect the image, two elements and a camera;
   - switch views between picking and capturing and expect the mismatch message;
   - edit the model during a capture of a large sheet and expect the stale message.

   Depends on 3 and 8.
