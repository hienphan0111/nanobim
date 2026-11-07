# Intake brief: focus a captured viewpoint in Revit (P3, local part of R2-REVIT-07)

This brief scopes one intake. Issue bodies may cite it (it is committed on the feature branch) and must also cite the PRD and contracts named below.

## Goal
Make `local.focusViewpoint` work end to end, from the desktop to the agent, the add-in and back. After a capture (f77) on the Model check page, the user presses **"Mở lại trong Revit"** (open again in Revit). Revit then:
- makes the captured view the active view;
- selects the captured elements that still exist;
- zooms to them.

It returns an **applied ACK** that carries the actual context, view and selection. The UI reports success only after that ACK, never after a request is merely accepted.

This feature focuses only viewpoints held in the agent's local capture store (f77, 24 h). Server viewpoints, issue sources, the assignee flow, cross-revision reconciliation (R2-REVIT-08) and restoring a 3D camera are later features.

PRD:
- `06_Revit_MCP_va_thao_tac.md` § Capture và focus:
  - step 3: "File đóng → hướng dẫn mở trong Revit; không tự mở path do issue cung cấp." (a closed file means telling the user to open it in Revit; never open a path an issue provides)
  - step 5: "Adapter mở target, đặt vùng nhìn/selection theo capability và kiểm lại actual view/document. UI báo thành công sau applied ACK; request accepted không đủ." (the adapter opens the target, sets the view area and selection as its capability allows, and re-checks the actual view and document; the UI reports success after the applied ACK, and an accepted request is not enough)
  - line 42: "Camera unsupported hoặc deleted element vẫn có ảnh để đọc, không nhảy sang file khác." (with an unsupported camera or a deleted element the image is still readable; never jump to another file)
- `06` line ~113: a hash mismatch blocks snapshot, capture, focus and write. Focus sits behind the same handshake gate as capture.
- `19_Requirements.md` § R2-REVIT-07:
  - **Pass:** clicking the image opens the right view, sheet or viewport and the selection.
  - **Mandatory failure cases:** a wrong document, a deleted target, an unsupported camera or a wrong ACK is reported as an error.
  - Contract `FocusRequestResult`, fixture `F-RVT-FOCUS`.
- `19_Requirements.md` § R2-REVIT-08: never open an arbitrary file from a path, and never report success when the bridge has only received the request. Version reconciliation is **out of scope** here.
- `19_Requirements.md` § R2-REVIT-02: all Revit API calls go through a valid `ExternalEvent`, and no live Revit object crosses the pipe.

Contracts today:
- `desktop-bridge.json`: `local.focusViewpoint`, route `POST /projects/{projectId}/viewpoint-focus`, request `focus-request.json` `{viewpointId, expectedContext, reconciliationToken?}`, result `focus-result.json` `{operationId, state: "APPLIED", actualContext, actualViewUniqueId, selectedUniqueIds, warnings}`, status `SCHEMA_BASELINE_NOT_IMPLEMENTED`.
- `addin-channel-work.json`: `work` is `oneOf` null, `snapshot.read` or `viewpoint.capture` (since #475).
- `agent-channel-reply.json` description: the error codes, including the f77 capture sentence.

## Facts the design relies on (verified in code)
- **The capture path (f77) is the pattern to copy:**
  - agent: `agent/src/NanoBIM.Agent/Methods/CaptureMethods.cs` (validation order, the 20 s wait, idempotency), `AdapterCaptureResultMethod.cs`, `Work/CaptureWaiters.cs` and `Work/AdapterWorkQueue.cs`;
  - add-in Core: `revit-addin/src/NanoBIM.RevitAddin.Core/Work/{WorkItem.cs, WorkItemParser.cs, CaptureJob.cs, IViewCapturer.cs, WorkPoller.cs, RevitWorkQueue.cs}`;
  - add-in Shell: `revit-addin/src/NanoBIM.RevitAddin.Shared/RevitViewCapturer.cs`;
  - main: `apps/desktop/src/main/{agent-link.ts, local-forwarder.ts, dispatcher.ts}`;
  - renderer: `apps/desktop/src/renderer/pages/{capture-controller.ts, capture-messages.ts, capture-section.tsx}`.
- `agent/src/NanoBIM.Agent/Captures/CaptureStore.cs` keeps each viewpoint per project with its full `viewpoint.json`. That JSON holds `target.context` (the capture-time context, verbatim), `target.viewUniqueId`, `target.elementUniqueIds` and `target.camera`.
- The add-in bumps the epoch only on `DocumentChanged` (`DocumentEvents.cs` → `_tracker.MarkChanged`). View activation and selection changes do not bump it. `ViewActivated` updates the tracked `activeView`, which flows into the documents report.
- **Revit API facts:**
  - `UIDocument.ActiveView = view`, `Selection.SetElementIds` and `UIView.ZoomAndCenterRectangle` need **no transaction**.
  - `View3D.SetOrientation` needs a transaction, which would fire `DocumentChanged` and bump the epoch. So the camera is **not** restored in this feature.

## Decisions (taken for this intake; confirm or edit before running)
1. **Contract changes, all in one issue. A maintainer SCOPE-2 exception covers `docs/prd/contracts/**`, `docs/prd/manifest.json` and `docs/prd/validation/**`, following the precedent of #395, #401, #417, #425, #436, #445 and #475.**
   - **`addin-channel-work.json`:** add a fourth `oneOf` branch and update the description, which now names all three kinds:
     ```
     { workId: uuid, kind: const "viewpoint.focus", documentKey, epoch,
       viewUniqueId (minLength 1),
       elementUniqueIds: string[] (maxItems 1000),   // may be empty
       hasCamera: boolean }                           // true → the add-in warns CAMERA_NOT_RESTORED
     ```
     Add an example.
   - **New `addin-channel-focus-result.json`:** the payload of the add-in request `adapter.focusResult`, whose reply result is `{}`:
     ```
     { workId: uuid, status: "APPLIED" | "FAILED",
       failureCode?: "STALE" | "DOCUMENT_CLOSED" | "DOCUMENT_NOT_ACTIVE" | "TARGET_NOT_FOUND" | "VIEW_NOT_OPENABLE" | "VIEW_NOT_ACTIVE",
       documentKey, epoch: int,
       actualViewUniqueId?: string (minLength 1),     // APPLIED only
       selectedUniqueIds: string[] (maxItems 1000),
       warnings: ("CAMERA_NOT_RESTORED" | "ELEMENTS_NOT_FOUND")[] (uniqueItems, maxItems 2),
       missingElementCount: int ≥ 0 }
     ```
     `failureCode` is required if and only if the status is `FAILED`; `actualViewUniqueId` is required if and only if it is `APPLIED`. Express this with `if`/`then` or `oneOf`, plus a positive, a failed and a negative example.
   - **`focus-result.json`:** unchanged. Its `warnings` strings are, in this feature, `CAMERA_NOT_RESTORED`, `ELEMENTS_NOT_FOUND` and `MODEL_CHANGED_SINCE_CAPTURE`. Note this in the schema `description` only; the `items` stay `string`.
   - **`agent-channel-reply.json` description:** add a sentence. The focus method (`local.focusViewpoint`) reuses:
     - `SNAPSHOT_STALE` (`expectedContext.epoch` is not the current epoch, or the epoch changed during the focus);
     - `CONTEXT_MISMATCH` (no matching context, the viewpoint belongs to another binding or document, or the document is not the active document of its Revit session);
     - `NOT_FOUND` (unknown or expired viewpoint);
     - `SCOPE_UNSUPPORTED` (`reconciliationToken` given; reconciliation is not supported yet);
     - `REVIT_BUSY`, `DEADLINE_EXCEEDED`, `IDEMPOTENCY_CONFLICT`, `INVALID_REQUEST`, `LOCAL_HANDSHAKE_REQUIRED` and `DEVICE_NOT_ENROLLED`;

     and add `FOCUS_FAILED` (the add-in could not open the target: the view was deleted, is not openable, or the applied view differs from the target; not retryable).
   - Regenerate the bundled and generated artifacts and the manifest hashes with the repo's existing scripts.
   - **All bridge entries keep `SCHEMA_BASELINE_NOT_IMPLEMENTED`; never change a status.**
2. **The context rule (agent):**
   - `expectedContext` must match a current context exactly as for capture: no match → `CONTEXT_MISMATCH`; same apart from the epoch → `SNAPSHOT_STALE`.
   - The stored viewpoint's `target.context` must have the same `bindingId` and `documentKey` as `expectedContext`, otherwise → `CONTEXT_MISMATCH`. Focus never jumps to another file.
   - If its `epoch` or `sessionId` differs (the model was edited, or Revit was restarted, since the capture), focus still runs, and the result carries the warning `MODEL_CHANGED_SINCE_CAPTURE`.
   - The document must be the **active document** of its session, otherwise → `CONTEXT_MISMATCH`, and the UI asks the user to switch to it in Revit. The agent never asks the add-in to open or activate a document.
3. **Add-in Core** (pure and testable, like `CaptureJob`):
   - `WorkItemParser` accepts `viewpoint.focus` into a `FocusWorkItem`. It rejects more than 1000 ids, an empty `viewUniqueId` and a missing or ill-typed member, exactly as the other kinds are rejected.
   - A new `IViewFocuser` port has `FocusOutcome Focus(FocusWorkItem item, int handleId)`. It runs on the Revit thread and returns either success `{actualViewUniqueId, selectedUniqueIds, missingElementCount}` or a failure code.
   - A new `FocusJob` runs on `RevitWorkQueue` through `IRevitDispatcher`. In order, it:
     1. resolves the document (`DOCUMENT_CLOSED`), checks that it is active (`DOCUMENT_NOT_ACTIVE`) and that the epoch equals `item.epoch` (`STALE`);
     2. calls the focuser;
     3. re-reads the document, the epoch and the tracked active view. A closed document gives `DOCUMENT_CLOSED`, a changed epoch gives `STALE`, and an active view ≠ `item.viewUniqueId` gives `VIEW_NOT_ACTIVE` (the wrong-ACK case).

     A focuser that throws gives `VIEW_NOT_OPENABLE`. The job then sends exactly one `adapter.focusResult` with the epoch it read, `selectedUniqueIds` deduped and capped at 1000, and `warnings` built from `hasCamera` and `missingElementCount > 0`. Focus writes no files and needs no cleanup.
   - Generation fencing, session-loss invalidation and one work item at a time per session work as for capture.
4. **Add-in Shell** (`Shared`, every lane): a `RevitViewFocuser` runs inside the existing `ExternalEvent` slice:
   - **View:** `doc.GetElement(viewUniqueId) as View`. If it is missing → `TARGET_NOT_FOUND`. If it is a template, or not capturable by `ViewCapturability` → `VIEW_NOT_OPENABLE`. If it is not already active, set `uidoc.ActiveView = view`.
   - **Elements:** resolve each UniqueId with `doc.GetElement`. The ids that exist go to `uidoc.Selection.SetElementIds`. With an empty list, the selection is cleared. `missingElementCount` counts the ids not found.
   - **Zoom:** when at least one selected element has a `get_BoundingBox(view)`, call `ZoomAndCenterRectangle` on the `UIView` of the active view with the union box. Otherwise do not zoom.
   - **Read back:** `uidoc.ActiveView.UniqueId` and `Selection.GetElementIds()` mapped to `UniqueId`; those values are what the outcome reports.
   - **No transaction**, no model change and no camera change.
5. **Agent:**
   - **`local.focusViewpoint`:** validation order as in `captureViewpoint`:
     1. INVALID_REQUEST;
     2. LOCAL_HANDSHAKE_REQUIRED;
     3. DEVICE_NOT_ENROLLED;
     4. SCOPE_UNSUPPORTED (`reconciliationToken` present);
     5. NOT_FOUND (viewpoint not in the store for this project);
     6. CONTEXT_MISMATCH (no context, or another binding or document);
     7. SNAPSHOT_STALE (epoch);
     8. CONTEXT_MISMATCH (not the active document);
     9. REVIT_BUSY.

     Then the agent:
     - queues `viewpoint.focus` with the stored `viewUniqueId`, `elementUniqueIds` and `hasCamera = camera != null`;
     - pushes `adapter.workAvailable`;
     - **waits** up to **20 s** for `adapter.focusResult` (→ `DEADLINE_EXCEEDED`). Adapter loss gives `CONTEXT_MISMATCH`.
   - **On `APPLIED`:**
     - The agent checks that `actualViewUniqueId == viewUniqueId` and `documentKey` matches, otherwise → `FOCUS_FAILED`.
     - It returns a `focus-result.json` with:
       - a fresh `operationId`;
       - `actualContext`, the expectedContext with the reported epoch;
       - `actualViewUniqueId` and `selectedUniqueIds`;
       - the add-in's `warnings`, plus `MODEL_CHANGED_SINCE_CAPTURE` from decision 2.
   - **On `FAILED`:** `STALE` maps to `SNAPSHOT_STALE`, `DOCUMENT_CLOSED`/`DOCUMENT_NOT_ACTIVE` map to `CONTEXT_MISMATCH`, and the others map to `FOCUS_FAILED`.
   - **Idempotency** works as for capture: a 64-key LRU per project. The same key with the same payload returns the same result **without focusing again**, and the same key with a different payload gives `IDEMPOTENCY_CONFLICT`.
   - The `adapter.focusResult` method follows `AdapterCaptureResultMethod.cs`: validate against the schema, a work id that is unknown or for another kind is rejected, and late results are dropped. Reuse or generalise `CaptureWaiters` rather than copying it.
   - Add `local.focusViewpoint` to the hello capabilities.
6. **Main:** forward `local.focusViewpoint` with a new `FOCUS_DEADLINE_MS = 25_000`, through the existing forwarder and dispatcher, with the bindings pushed first as for capture. The renderer never sets `Idempotency-Key` (API-8); main derives it from `intentId`.
7. **Renderer: a "Mở lại trong Revit" button** in the existing "Chụp view" section, under a shown capture. Messages go in a new `focus-messages.ts`, Vietnamese, house tone. A new pure `focus-controller.ts` follows `capture-controller.ts`:
   - **Pressing it** sends `focusViewpoint({path: {projectId}, header: {}, body: {viewpointId, expectedContext: <the picked model's current context, verbatim>}}, {intentId})`. On a transport failure it retries once with the same intentId.
   - **One focus at a time:** the button reads "Đang mở…" (opening) while busy. A generation token drops late replies after a model or project change or a new capture.
   - **Success** (only after the `APPLIED` reply): "Đã mở view {name} trong Revit, chọn {n} phần tử." (opened view {name} in Revit and selected {n} elements). Then one line per warning:
     - `ELEMENTS_NOT_FOUND`: "Một số phần tử đã chụp không còn trong model." (some captured elements are no longer in the model)
     - `CAMERA_NOT_RESTORED`: "Chưa khôi phục được góc nhìn 3D; đã mở đúng view." (the 3D camera was not restored; the right view was opened)
     - `MODEL_CHANGED_SINCE_CAPTURE`: "Model đã thay đổi từ lúc chụp; kiểm tra lại vị trí." (the model changed since the capture; check the location again)
   - **Error messages:**
     - `CONTEXT_MISMATCH`: "Chuyển sang model này trong Revit rồi thử lại." (switch to this model in Revit, then try again)
     - `SNAPSHOT_STALE`: "Model vừa thay đổi. Thử lại." (the model just changed; try again)
     - `FOCUS_FAILED`: "View đã chụp không còn trong model hoặc không mở được." (the captured view is no longer in the model or cannot be opened)
     - `NOT_FOUND`: "Ảnh chụp đã hết hạn. Chụp lại." (the capture expired; capture again)
     - `REVIT_BUSY` and `DEADLINE_EXCEEDED`: reuse the f77 texts;
     - the others reuse the f71/f75 texts.
   - **Accessibility:** the result is announced once in the existing live region, and the button has a label.
8. **Out of scope:**
   - server viewpoints, issue sources and focusing from the issue detail page (R2-ISSUE-06);
   - `reconciliationToken` and cross-revision mapping (R2-REVIT-08);
   - restoring the 3D camera;
   - sheet and viewport targets;
   - linked models;
   - activating or opening another document;
   - clicking the image itself (the button is the one entry point).

## Suggested issues
1. **Contracts** (decision 1), with the SCOPE-2 exception comment. Acceptance:
   - the schemas validate their examples, including the negative focus-result example;
   - the manifest and generated artifacts are current;
   - every bridge entry has status `SCHEMA_BASELINE_NOT_IMPLEMENTED`.

   Independent.
2. **Add-in Core:** the `viewpoint.focus` parse, `IViewFocuser`, `FocusJob`, `adapter.focusResult`, and poller and queue dispatch (decision 3). Tests:
   - the happy path;
   - the epoch bump inside `Focus` → `STALE`;
   - wrong epoch before → `STALE` with no focuser call;
   - not active → `DOCUMENT_NOT_ACTIVE`, and closed → `DOCUMENT_CLOSED`;
   - an active view different after `Focus` → `VIEW_NOT_ACTIVE`;
   - a throwing focuser → `VIEW_NOT_OPENABLE`, and the queue keeps serving;
   - the warnings from `hasCamera` and missing elements;
   - a stale generation sends nothing;
   - every result validates against the schema.

   Depends on 1.
3. **Add-in Shell `RevitViewFocuser`** on the `ExternalEvent`, for every lane (decision 4). Keep the logic in Core and the Shell thin, and add source-scan tests that it opens no transaction and calls no `SetOrientation`, `OpenAndActivateDocument` or `ShowElements`. Depends on 2.
4. **Agent: queue `viewpoint.focus` work and serve `adapter.focusResult`** (decision 5, method part). Reuse or generalise the capture waiters. Depends on 1.
5. **Agent: `local.focusViewpoint`** with the validation order, the context rule (decision 2), the 20 s wait, the ACK check, error mapping, idempotency without a second focus, and the capabilities entry. Tests:
   - each error in order;
   - another `documentKey` → `CONTEXT_MISMATCH`;
   - an edited model → `MODEL_CHANGED_SINCE_CAPTURE`;
   - a wrong `actualViewUniqueId` → `FOCUS_FAILED`;
   - the timeout;
   - a disconnect during the wait;
   - the replay sends no second work item.

   Depends on 4.
6. **End-to-end test**, like #484: capture, then focus, through the agent and the add-in Core with fake capturer and focuser. It also covers focus after an epoch change (applied with `MODEL_CHANGED_SINCE_CAPTURE`) and focus after the view was deleted (`FOCUS_FAILED`). Depends on 2 and 5.
7. **Main forwarding** of `local.focusViewpoint` with `FOCUS_DEADLINE_MS` (decision 6). Depends on 1.
8. **Renderer `focus-controller.ts` and `focus-messages.ts`** (decision 7). Tests:
   - the request built verbatim with the current context;
   - no `Idempotency-Key`;
   - the transport retry with the same intentId;
   - one focus at a time;
   - late replies dropped;
   - each warning and error message.

   Depends on 7.
9. **Renderer: the "Mở lại trong Revit" button** in `capture-section.tsx` (decision 7). Tests:
   - shown only with a capture;
   - busy text;
   - the success line with the warning lines;
   - each error;
   - reset on a model change and on a new capture;
   - the live region announces once.

   Depends on 8.
10. **README:** extend `revit-addin/README.md` with "Mở lại view đã chụp trên Revit thật" (opening a captured view on real Revit):
    - capture a 3D view with two elements selected, switch to another view, press "Mở lại trong Revit", and expect the view back, the two elements selected and the camera warning;
    - delete one element, then focus, and expect the missing-element warning;
    - switch to another model, then focus, and expect the switch message.

    Depends on 3 and 9.
