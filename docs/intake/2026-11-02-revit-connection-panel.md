# Intake brief: Revit connection panel on the project page (P1)

This brief scopes one intake. Issue bodies may cite it (it is committed on the feature branch) and must also cite the PRD and contracts named below.

## Goal
The desktop Project page (`apps/desktop/src/renderer/pages/project-detail.tsx`, route `project`) gains a **Revit connection** panel. The panel shows the agent state and the Revit session state (`READY`, `RESTART_REVIT_REQUIRED`, `UNSUPPORTED`, `BUSY`, `NO_REVIT`) for the current project, by calling the f68 bridge methods `local.localHandshake` and `local.localContext`.

Today the owner has no way to see whether the f69/f70 add-in reached `READY`. `revit-addin/README.md` says to "call local.localHandshake", but no UI does that.

Two inputs the handshake needs are missing in the renderer:
1. **`workerBuildHash`:** `desktop.bootstrap` does not expose the agent's build hash. This feature adds it (decision 1).
2. **`expectedAdapterBuildHash`:** per the PRD this comes from the signed release manifest (P7), which does not exist yet. Until then the panel takes it from a **dev field** (decision 4).

PRD:
- `06_Revit_MCP_va_thao_tac.md` § "State model thay cho một đèn connected": the separate Worker/device, Revit session and binding layers. Also: "Trang Dự án vào lần đầu tải registry rồi kiểm tra connection; khi đổi project/session/config dùng generation token để loại response cũ. Đề xuất refresh health 15 giây khi foreground, stale sau 45 giây không ACK … Không background spam modal lỗi." (On first entry the Project page loads the registry and then checks the connection; when the project, session or config changes, a generation token discards stale responses. Proposed health refresh every 15 s in the foreground, stale after 45 s without an ACK … No background error-modal spam.)
- § "Handshake và version skew": `RESTART_REVIT_REQUIRED` on a hash mismatch.
- `22_Electron_desktop_va_IPC.md` (the renderer only talks to main through the typed bridge).

Contracts:
- `desktop-bridge.json` `local.localHandshake` / `local.localContext` (payload `{header, body}` / `{path, header, body}`, both `mutation: true`) and `desktop.bootstrap`;
- `schemas/desktop-bootstrap.json` (`additionalProperties: false`);
- `bridge-handshake-request.json`, `context-request.json`, `context-result.json`.

## Decisions (taken for this intake; confirm or edit before running)
1. **Contract: `desktop-bootstrap.json` gains `agentBuildHash`.** It has type `["string","null"]`, pattern `^[a-f0-9]{64}$`, and is **required**.
   - Update every example and fixture that builds a bootstrap, plus the manifest and validators. Follow #395/#401.
   - This is its own issue under the repo rule for `docs/prd/contracts`.
2. **Main fills it.** The dispatcher's bootstrap handler returns the build hash that main verified in the agent hello ack (`verifiedAgentBuildHash` in `apps/desktop/src/main/index.ts`) when `agentState === "READY"`, and `null` otherwise.
   - It is never logged.
   - The dev mock bridge (if one serves `desktop.bootstrap`) returns `null` or a fixed fake hash in the same shape.
3. **Renderer controller `revit-connection-controller.ts`,** pure, with an injected bridge, clock, visibility source and random source, following existing controllers such as `device-list-controller.ts`.
   - **Inputs:** `bootstrap.agentState`, `bootstrap.agentBuildHash`, the current `projectId` (`current-project.ts`) and the expected hash (decision 4).
   - **Flow:**
     1. If `agentState !== "READY"` or `agentBuildHash === null`, show the view `AGENT_NOT_READY` and do not call anything.
     2. Otherwise call `local.localHandshake` with body `{workerBuildHash, expectedAdapterBuildHash, adapterContractVersion: "2.1", nonce, projectId}`. The nonce is 32 random bytes, lowercase hex, and fresh per call.
     3. Then call `local.localContext` every **15 s** while the window is visible. Pause while it is hidden, and refresh immediately when it becomes visible again.
     4. A context error `LOCAL_HANDSHAKE_REQUIRED` (409) triggers exactly one re-handshake, then a retry.
   - **Re-handshake triggers:** the project changes, the expected hash changes, or `agentBuildHash` changes.
   - **Generation token:** every trigger bumps a generation, and responses from an older generation are dropped.
   - **Intents:** each call gets a new `intentId` and `Idempotency-Key`. A retry of the *same* request after a transport failure reuses them, matching the existing mutation pattern.
   - **Staleness:** if no context succeeded for **45 s**, the last result is shown with a "stale" marker. Errors never open modals; the panel shows them inline only.
   - **View model, a single union:**
     - `AGENT_NOT_READY {agentState}`;
     - `NEEDS_EXPECTED_HASH`;
     - `CHECKING`;
     - `RESULT {state, adapterBuildHash, processId, checkedAt, stale}`;
     - `ERROR {kind}`.
   - **Error kinds:**
     - `DEVICE_NOT_ENROLLED` (409);
     - `AGENT_BUILD_HASH_MISMATCH` (409), which triggers a bootstrap refresh;
     - `AGENT_UNAVAILABLE` (503);
     - `SIGNED_OUT` (403 `CAPABILITY_NOT_ENABLED`);
     - `INVALID` (400);
     - `UNKNOWN`.
4. **The expected hash is a dev field until P7.**
   - **The field:** labelled "Hash add-in mong đợi (dev)" (expected add-in hash, dev). It is validated as 64 lowercase hex before any call; an empty field gives the view `NEEDS_EXPECTED_HASH` and no call.
   - **Storage:** in `localStorage` under `machbim.dev.expectedAdapterBuildHash`, with every access in try/catch; it works without storage. It is **not** in the backend-synced `PreferencesStore`.
   - **Shortcut button:** in a `RESULT` with `RESTART_REVIT_REQUIRED` and a non-null `adapterBuildHash`, the button "Dùng hash add-in đang kết nối (dev)" (use the connected add-in's hash, dev) copies `adapterBuildHash` into the field.
   - **Shortcut comment:** add `// shortcut: dev-entered expected hash; replace with the signed release manifest in P7.` at the point of use.
5. **The panel UI** is a section in `project-detail.tsx`, built with the existing components and styles. Messages live in a new `revit-connection-messages.ts`, in Vietnamese, matching the house tone:
   - `READY`: "Revit đã kết nối (PID {processId})." (Revit is connected.)
   - `NO_REVIT`: "Chưa có Revit nào kết nối. Mở Revit có cài add-in NanoBIM." (No Revit is connected. Open a Revit that has the NanoBIM add-in installed.)
   - `RESTART_REVIT_REQUIRED`: "Add-in đang chạy khác bản mong đợi. Đóng Revit, cài lại add-in rồi mở lại." (The running add-in differs from the expected build. Close Revit, reinstall the add-in and reopen.)
   - `UNSUPPORTED`: "Phiên bản Revit này chưa được hỗ trợ." (This Revit version is not supported yet.)
   - `BUSY`: "Revit đang bận." (Revit is busy.)
   - `AGENT_NOT_READY`: "Dịch vụ cục bộ chưa sẵn sàng ({agentState})." (The local service is not ready.)
   - `DEVICE_NOT_ENROLLED`: "Máy này chưa được đăng ký. Đăng ký thiết bị trong Cài đặt." (This machine is not enrolled. Enroll the device in Settings.) Include a link to the device page, if one already exists.
   - `SIGNED_OUT`: "Đăng nhập để kiểm tra kết nối Revit." (Sign in to check the Revit connection.)
   - stale marker: "(cũ, lần kiểm tra cuối {time})" (stale, last checked at {time}), using `format-time.ts`.

   The panel also shows `adapterBuildHash` (first 12 hex characters, with the full value in a title or tooltip) and `checkedAt`, plus a "Kiểm tra lại" (check again) button that forces a re-handshake. It is accessible: there is a live region for state changes, every control has a label, and status is never conveyed by colour alone.
6. **README.** Replace the "Verify READY" steps in `revit-addin/README.md` with: open the desktop app, sign in, open a project, paste the hash that `install-dev.ps1` printed into the panel, and expect `READY`. A different hash gives `RESTART_REVIT_REQUIRED`.
7. **Out of scope:**
   - the signed manifest and per-year expected hashes;
   - `contexts[]`, document binding, listModels and snapshot;
   - any `bridge-core` change;
   - a backend change;
   - a production build switch to hide the dev field. Note it as a shortcut.

## Suggested issues
1. **Contract:** `agentBuildHash` in `desktop-bootstrap.json`, plus examples, fixtures, manifest and validators.
2. **Main:** the bootstrap returns `agentBuildHash` (READY → verified hash, otherwise `null`), plus the dev mock. Tests:
   - READY returns the verified hash; every other state returns `null`;
   - the result validates against the schema;
   - the hash is not logged.

   Depends on 1.
3. **Renderer controller.** Tests with a fake clock, bridge and visibility, covering:
   - every flow step and every view-model case;
   - the 15 s poll and the pause while hidden;
   - the 45 s stale marker;
   - the one-shot re-handshake on `LOCAL_HANDSHAKE_REQUIRED`;
   - the generation drop on a project change;
   - the nonce format;
   - intent reuse only on a transport retry.

   Depends on 2 for the types.
4. **Panel UI, messages, the dev field and the README.** Tests (vitest + Testing Library, as in the existing page tests):
   - each state renders its message;
   - an invalid hash disables checking;
   - the "use connected hash" button fills the field;
   - "Kiểm tra lại" forces a re-handshake;
   - the live region updates.

   Depends on 3.
