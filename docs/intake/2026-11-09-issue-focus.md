# Intake brief: focus an issue's viewpoint in Revit from the issue detail (P3, R2-ISSUE-06 + R2-REVIT-07)

This brief scopes one intake. Issue bodies may cite it (it is committed on the feature branch) and must also cite the PRD and contracts named below.

## Goal
Close the P3 loop "capture → issue → focus → close" (`15_Roadmap_va_tich_hop.md`, P3 row). The assignee opens an issue that was created from a capture (f79, `source.kind: MODEL` with `viewpointId`) and presses **"Mở trong Revit"** (open in Revit) in the issue detail. Revit **on their own machine** then:
- makes the captured view the active view;
- selects the captured elements that still exist;
- zooms to them.

The UI reports success only after the add-in's applied ACK.

f78 can only focus captures held in the local agent store (`local.focusViewpoint`, viewpoint id = local capture id, 24 h). Here the target comes from the **server viewpoint** (`shared.getViewpoint`, f79). The capturer's local store is never involved, so focus also works on another machine and after the capture expired.

PRD:
- `19_Requirements.md` § R2-ISSUE-06: "Mở đúng trang hồ sơ hoặc gọi focus khi target hợp lệ." (open the right document page, or call focus when the target is valid) Mandatory failure case: "Không suy target từ pixel của ảnh đính kèm." (never infer a target from the pixels of an attached image) Contract `IssueViewpointReference`.
- `19_Requirements.md` § R2-REVIT-07: "Click ảnh mở đúng view/sheet/viewport và lựa chọn tại máy assignee." (clicking the image opens the right view/sheet/viewport and selection on the assignee's machine) Mandatory failure cases: a wrong document, a deleted target, an unsupported camera or a wrong ACK is reported as an error.
- `19_Requirements.md` § R2-REVIT-08: never open an arbitrary file from a path, and never report success when the bridge has only received the request.
- `06_Revit_MCP_va_thao_tac.md` § Capture và focus:
  - step 3: "File đóng → hướng dẫn mở trong Revit; không tự mở path do issue cung cấp." (a closed file means telling the user to open it in Revit; never open a path an issue provides)
  - step 5: the UI reports success after the applied ACK, and an accepted request is not enough.
- `22_Electron_desktop_va_IPC.md`: no base64 over IPC, presigned URLs stay in main, and the renderer never sets `Idempotency-Key` (API-8).

## Facts the design relies on (verified in code)
- **`documentKey` is stable across machines** for cloud, central and standalone documents: `revit-addin/src/NanoBIM.RevitAddin.Core/Documents/DocumentKeyDeriver.cs` (`cloud:<project>/<model>`, `central:<guid>`, standalone `ProjectInformation.UniqueId`). `SESSION_ONLY` documents never join a context (`agent/src/NanoBIM.Agent/Methods/ContextJoin.cs`). So the server viewpoint's `target.context.bindingId` and `documentKey` match the assignee's current context. Its `sessionId` and `epoch` do not, and that is expected.
- **The f78 focus pipeline to reuse:**
  - agent: `agent/src/NanoBIM.Agent/Methods/FocusMethods.cs`. It covers the validation order, the context rule, `WorkWaiters`, `FocusResultCache`, the ACK check and the `MODEL_CHANGED_SINCE_CAPTURE` warning. It reads the target from `CaptureStore`; only that lookup differs here.
  - add-in: `FocusJob` and `RevitViewFocuser`, which need **no change**. The `viewpoint.focus` work item already carries `documentKey`, `epoch`, `viewUniqueId`, `elementUniqueIds` and `hasCamera`.
  - main: `apps/desktop/src/main/agent-link.ts` (`FOCUS_DEADLINE_MS = 25_000`) and the f79 desktop-composed handlers (`assets.getViewpointImage`), which call `shared.getViewpoint` with the signed-in session.
  - renderer: `apps/desktop/src/renderer/pages/focus-controller.ts` (retry once with the same intentId, generation token, success only on `APPLIED`) and `focus-messages.ts`.
- **The issue detail** (`apps/desktop/src/renderer/pages/issue-detail.tsx`, `IssueDetailPanel`, mounted from `issue-list.tsx`) already shows the viewpoint image (#511) when `issue.viewpointId` is set. `issue.source` carries `kind` and, for MODEL, `bindingId`.
- **The renderer gets current contexts only through `RevitConnectionSection`** (`revit-connection.tsx`, with an `onContexts` callback), which also owns the local handshake. `project-documents.tsx` and `model-check.tsx` mount it. The issues page does not mount it yet.
- Server viewpoints are always `sourceKind: REVIT_CAPTURE` with a view target (f79 `viewpoint-create.json`). `sheetUniqueId`/`viewportUniqueId` exist in `viewpoint.json` but are never written yet.

## Decisions (taken for this intake; confirm or edit before running)
1. **Contract changes, all in one issue. A maintainer SCOPE-2 exception covers `docs/prd/contracts/**`, `docs/prd/manifest.json` and `docs/prd/validation/**`, following the precedent of #395, #401, #417, #425, #436, #445, #475, #490 and #501.**
   - **`desktop-bridge.json`:** a new entry `desktop.focusServerViewpoint`, `target: "desktop"`, `operationId: null`, `route: null`, phase P3, status `SCHEMA_BASELINE_NOT_IMPLEMENTED`. `payloadSchema`:
     ```
     { projectId: uuid,
       viewpointId: uuid,                  // SERVER viewpoint id (shared.createViewpoint / shared.getViewpoint), not a local capture id
       expectedContext: common.json#/$defs/context }
     ```
     `additionalProperties: false`. `resultSchema` `focus-result.json`, `successStatus` 200. The description lists the errors: `NOT_FOUND`, `SCOPE_UNSUPPORTED` (no target, or a sheet/viewport target), `CONTEXT_MISMATCH`, `SNAPSHOT_STALE`, `REVIT_BUSY`, `DEADLINE_EXCEEDED`, `FOCUS_FAILED`, `IDEMPOTENCY_CONFLICT`, `LOCAL_HANDSHAKE_REQUIRED`, `DEVICE_NOT_ENROLLED`, plus the forwarded backend codes. Add a `domainRules` line: "desktop.focusServerViewpoint takes the SERVER viewpoint id; main reads the target with shared.getViewpoint and sends it to the agent with agent.focusTarget; the renderer never supplies a target."
   - **New `agent-focus-target.json`:** the payload of the pipe-only main-to-agent method `agent.focusTarget`, whose result is `focus-result.json`:
     ```
     { projectId: uuid, idempotencyKey: uuid,
       expectedContext: common.json#/$defs/context,
       target: viewpoint.json#/properties/target }
     ```
     `additionalProperties: false`, with one positive and one negative example (a missing `idempotencyKey`).
   - **`agent-channel-request.json` description:** name `agent.focusTarget` among the agent-internal methods, with its payload and result, as pipe-only from main to agent.
   - **`agent-channel-reply.json` description:** add a sentence. `agent.focusTarget` reuses the `local.focusViewpoint` codes, except `NOT_FOUND`, which is never returned because the target is given. It also returns `SCOPE_UNSUPPORTED` when the target has `sheetUniqueId` or `viewportUniqueId`.
   - **`focus-result.json`:** unchanged.
   - Regenerate the bundled and generated artifacts and the manifest hashes with the repo's existing scripts. The preload's `BridgeApi` type picks up the new method from the generated registry.
   - **All bridge entries keep `SCHEMA_BASELINE_NOT_IMPLEMENTED`; never change a status.**
2. **Agent: `agent.focusTarget`.** First extract the shared pipeline from `FocusMethods.cs`, so the two methods differ only in how they get the target. The shared code runs the context checks, enqueue, wait, ACK check, warnings and idempotency. Do not copy-paste it.
   - Validation order:
     1. INVALID_REQUEST (schema);
     2. LOCAL_HANDSHAKE_REQUIRED;
     3. DEVICE_NOT_ENROLLED;
     4. SCOPE_UNSUPPORTED (`sheetUniqueId` or `viewportUniqueId` present);
     5. CONTEXT_MISMATCH (no matching context, or `target.context` has another `bindingId` or `documentKey` than `expectedContext`);
     6. SNAPSHOT_STALE (epoch);
     7. CONTEXT_MISMATCH (not the active document);
     8. REVIT_BUSY.
   - The rest is identical to `local.focusViewpoint`: 20 s wait, `DEADLINE_EXCEEDED`, adapter loss → `CONTEXT_MISMATCH`, ACK check → `FOCUS_FAILED`, failure mapping.
   - `MODEL_CHANGED_SINCE_CAPTURE` is added when `target.context.epoch` or `sessionId` differs from `expectedContext`. On another machine this is always the case, which is correct.
   - **Idempotency** by `(projectId, idempotencyKey)` in the existing `FocusResultCache`, which caches only APPLIED results. The payload hash covers `expectedContext` and `target`. A replay never sends a second work item.
   - `local.focusViewpoint` behaviour and tests stay as they are. Add `agent.focusTarget` to the agent's method registry. It is pipe-only and is **not** added to the hello capabilities that main advertises to the renderer.
3. **Main: `desktop.focusServerViewpoint`** (a desktop-composed handler beside `assets.getViewpointImage`). It is advertised only when signed in and the agent link is present.
   1. Validate the payload (INVALID_REQUEST).
   2. Call `shared.getViewpoint` with the signed-in session. Backend errors are forwarded (404 → `NOT_FOUND`).
   3. No `target`, or a target with `sheetUniqueId`/`viewportUniqueId` → `SCOPE_UNSUPPORTED`.
   4. `target.context.bindingId !== expectedContext.bindingId` → `CONTEXT_MISMATCH`, checked before any agent call.
   5. Call `agent.focusTarget` with `{projectId, idempotencyKey, expectedContext, target}`. The `idempotencyKey` is derived by main from the renderer's `intentId` (API-8), the same way as for `local.focusViewpoint`. Deadline: `FOCUS_DEADLINE_MS` for the agent call.
   6. Validate the reply against `focus-result.json` and return it. Agent error codes pass through unchanged.

   The renderer never supplies a target. Main never logs the target JSON.
4. **Desktop dev mock** (`apps/desktop/dev/mock-bridge.ts`): serve `desktop.focusServerViewpoint` for a viewpoint the mock's `shared.createViewpoint` stored. The checks are the binding check, `NOT_FOUND`, and an `APPLIED` result with `MODEL_CHANGED_SINCE_CAPTURE`, so that the button can be exercised in dev. Every result validates against its schema.
5. **Renderer:**
   - **Generalise `FocusController`** so the send function is injected. The capture section keeps calling `local.focusViewpoint`, and the issue detail calls `desktop.focusServerViewpoint`. Retry, generation and success-only-on-APPLIED stay in one place. Existing capture tests stay green, unchanged apart from construction.
   - **Messages** in `focus-messages.ts`, Vietnamese, house tone:
     - success without a view name: "Đã mở view trong Revit, chọn {n} phần tử." (opened the view in Revit and selected {n} elements);
     - on the issue page `MODEL_CHANGED_SINCE_CAPTURE` reads "Model có thể đã thay đổi từ lúc chụp; kiểm tra lại vị trí." (the model may have changed since the capture; check the location again);
     - `CONTEXT_MISMATCH` on the issue page reads "Mở model của issue này trong Revit rồi thử lại." (open this issue's model in Revit, then try again);
     - `SCOPE_UNSUPPORTED`: "Chưa mở được loại vị trí này trong Revit." (this kind of location cannot be opened in Revit yet);
     - the other codes reuse the f78 texts.
   - **Issues page:** `issue-list.tsx` mounts `RevitConnectionSection` when the local methods are enabled, exactly as `project-documents.tsx` does, and keeps the latest contexts from `onContexts` in state. It passes them to `IssueDetailPanel`.
   - **Issue detail:** under the viewpoint image, a button **"Mở trong Revit"** is shown only when `issue.source.kind === "MODEL"`, `issue.viewpointId` is set and `desktop.focusServerViewpoint` is enabled.
     - **Pressing it:** `expectedContext` = the current context whose `bindingId === issue.source.bindingId`, verbatim. With no such context, the controller shows the `CONTEXT_MISMATCH` text without calling the bridge.
     - **While busy** the button reads "Đang mở…" (opening). The result is announced once in a `role="status"` region, and the button has an accessible label.
     - **Reset** on an issue change, a project change or a context change for that binding (generation token).
   - The image itself stays an image; the button is the one entry point, as in f78. No target is ever derived from the image.
6. **Out of scope:**
   - sheet and viewport targets;
   - restoring the 3D camera;
   - `reconciliationToken` and cross-revision mapping (R2-REVIT-08);
   - DOCUMENT sources and opening a document page (the other half of R2-ISSUE-06);
   - focusing from the issue list rows or the board;
   - activating or opening another document in Revit;
   - backend changes, since `getViewpoint` already exists.

## Suggested issues
1. **Contracts** (decision 1), with the SCOPE-2 exception comment. Acceptance:
   - the new schema validates its examples, including the negative one;
   - the manifest and generated artifacts are current;
   - every bridge entry has status `SCHEMA_BASELINE_NOT_IMPLEMENTED`.

   Independent.
2. **Agent `agent.focusTarget`** with the pipeline extracted from `FocusMethods.cs` (decision 2). Tests:
   - each error in order;
   - a sheet target → `SCOPE_UNSUPPORTED`;
   - another `documentKey` → `CONTEXT_MISMATCH`;
   - another `sessionId` and `epoch` → `APPLIED` with `MODEL_CHANGED_SINCE_CAPTURE`;
   - a wrong `actualViewUniqueId` → `FOCUS_FAILED`;
   - the timeout;
   - a replay sends no second work item;
   - every existing `local.focusViewpoint` test passes unchanged.

   Depends on 1.
3. **Agent end-to-end test**, like #495: `agent.focusTarget` through the agent and the add-in Core with a fake focuser, for a target captured in another Revit session (a different `sessionId`, applied with the warning) and for a deleted view (`FOCUS_FAILED`). Depends on 2.
4. **Main `desktop.focusServerViewpoint`** (decision 3), plus the preload exposure. Tests:
   - the `getViewpoint` call with the session;
   - `NOT_FOUND` forwarding;
   - `SCOPE_UNSUPPORTED` for a missing target and for a sheet target;
   - the binding mismatch handled before any agent call;
   - the agent call with an `idempotencyKey` derived from `intentId`, stable across a retry;
   - the deadline;
   - an invalid agent reply → error;
   - not advertised when signed out or without the agent link;
   - no target in logs.

   Depends on 1.
5. **Desktop dev mock** (decision 4). Depends on 1.
6. **Renderer: generalise `FocusController` and add the issue-page messages** (decision 5, first two bullets). Tests:
   - the injected send function;
   - the issue variant sends `{projectId, viewpointId, expectedContext}` with no `Idempotency-Key`;
   - a retry with the same intentId;
   - the success line without a view name;
   - each issue-page message;
   - the capture section tests unchanged.

   Depends on 4.
7. **Renderer: "Mở trong Revit" in the issue detail** and `RevitConnectionSection` on the issues page (decision 5, last two bullets). Tests:
   - the button is shown only for MODEL plus `viewpointId` plus the method enabled;
   - the context is picked by `bindingId`;
   - no matching context gives the message and no bridge call;
   - the busy text;
   - success and warning lines;
   - each error;
   - reset on an issue change;
   - the live region announces once.

   Depends on 6.
8. **README:** extend `revit-addin/README.md` with "Mở vị trí issue trên máy khác" (opening an issue location on another machine):
   - user A captures a view with two elements and creates an issue assigned to user B;
   - on B's machine, with the same model bound and open, B presses "Mở trong Revit" and expects the view, the two elements selected and the "may have changed" warning;
   - with the model closed, B expects the "open this issue's model" message.

   Depends on 3 and 7.
