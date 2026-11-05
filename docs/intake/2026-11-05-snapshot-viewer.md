# Intake brief: snapshot viewer on the Model check page (P1)

This brief scopes one intake. Issue bodies may cite it (it is committed on the feature branch) and must also cite the PRD and contracts named below.

## Goal
f74 made `local.startSnapshot` and `local.getSnapshotPage` work from desktop main, but no renderer UI calls them. This feature registers the `model-check` route, which today shows `pageUnavailable`, with a **Model check** page. The page lets the user:
1. see the Revit connection (the existing f71 panel);
2. pick one open, bound model of the current project;
3. pick a scope (`SELECTED_ELEMENTS`, `ACTIVE_VIEW` or `EXPLICIT_IDS`) and the fields;
4. run a snapshot, watch its progress, and read the result as a paged table;
5. see clearly when a snapshot is `PARTIAL`, `STALE` or `FAILED`, or when Revit is `BUSY`.

This is the first real use of the f74 path and lets the owner verify f74 on a real Revit model.

PRD:
- `01_UI_baseline_va_pham_vi.md` line 18: `model-check` targets "Snapshot/rule runner/job, evidence, coverage". This feature delivers only the snapshot part; rules and AI come later (P3/P4).
- `06_Revit_MCP_va_thao_tac.md`:
  - § State model: snapshot states `QUEUED`, `READING`, `COMPLETE`, `PARTIAL`, `STALE`, `FAILED`. COMPLETE requires full coverage and `epochStart = epochEnd`.
  - Line ~32: "BUSY có progress, không để UI đứng lâu rồi giả completed" (BUSY shows progress; the UI never hangs and then fakes completion).
  - § Snapshot / identity: an epoch change stops the snapshot and requires a new one.
- `19_Requirements.md` § R2-REVIT-04: coverage must be explicit, and `SNAPSHOT_STALE` never merges data.
- `22_Electron_desktop_va_IPC.md`: the renderer uses only the typed bridge.
- `17_Test_va_nghiem_thu.md`: Partial results never pose as full; the "Partial snapshot không công bố tổng full model" rule (19 line ~698) applies in spirit.

Contracts:
- `desktop-bridge.json`: `local.startSnapshot`, `local.getSnapshotPage`, `local.localContext`, `local.listOpenDocuments`;
- `snapshot-request.json`, whose description holds the canonical `scopeHash` rule and the `builtin:`/`shared:` field-identity format;
- `snapshot-page.json`, `context-result.json`, `open-document-list.json`;
- the agent error codes in `agent-channel-reply.json`.

**No contract changes in this feature.**

## Decisions (taken for this intake; confirm or edit before running)
1. **Route and page.** Register `"model-check": ModelCheckPage` in `apps/desktop/src/renderer/pages/registry.tsx`.
   - **Prerequisites:** the page needs a signed-in user and a current project (`current-project.ts`). Without them it shows "Đăng nhập để kiểm tra mô hình." (sign in to check the model) or "Chọn một dự án trước." (pick a project first), with a link to the project catalog.
   - **Layout:** the existing `RevitConnectionSection` on top, reused unchanged except for decision 2, and the new `SnapshotSection` below it.
2. **Contexts from the connection panel.** `RevitConnectionSection` gains an optional prop `onContexts?: (contexts: Context[]) => void`.
   - It is called after every successful `local.localContext` with `result.contexts`, and with `[]` whenever the view leaves `RESULT` or the project changes.
   - The controller keeps its single poll, so the page makes no second `localContext` poll.
   - The Project page passes nothing and behaves exactly as today. Add a test that the callback fires with the contexts and with `[]`.
3. **Model picker.** Join the contexts with one `local.listOpenDocuments` call on `(sessionId, documentKey)`, made each time the set of contexts changes, to get `displayName` and `active`.
   - **Labels:** each option is labelled `displayName`, followed by "(đang mở)" (currently active) when the document is the active one in its Revit window.
   - **Empty state:** "Chưa có model nào của dự án đang mở trong Revit." (no project model is open in Revit), with a pointer to the Models page to bind one.
   - **Never shown:** `documentKey`, `bindingId` and `sessionId`.
4. **Scope form.**
   - **Kind radio:**
     - "Phần tử đang chọn" (selected elements), `SELECTED_ELEMENTS`;
     - "View đang mở" (active view), `ACTIVE_VIEW`;
     - "Theo UniqueId" (by UniqueId), `EXPLICIT_IDS`.
   - **Not-active hint:** `SELECTED_ELEMENTS` and `ACTIVE_VIEW` show "Model này cần là cửa sổ đang hoạt động trong Revit." (this model must be the active Revit window) when the picked document is not active. They are not disabled, because the agent is the authority and returns `CONTEXT_MISMATCH`.
   - **`EXPLICIT_IDS` input:** a textarea with one UniqueId per line. Lines are trimmed, blank lines dropped and duplicates removed; there must be 1–10 000 entries.
   - **Fields:** a textarea with one identity per line, validated against `^builtin:[A-Z0-9_]+$` or `^shared:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`, with 1–100 after dedupe. It defaults to `builtin:ALL_MODEL_MARK` and `builtin:ALL_MODEL_INSTANCE_COMMENTS`.
   - **Last used values:** fields and scope kind are remembered per user in `localStorage` under `machbim.modelCheck.lastSnapshot`, with every access in try/catch. They are not synced to the backend.
   - **Validation:** inline per field, and the "Chạy snapshot" (run snapshot) button is disabled until valid.
   - `includeLinks` is always `false`.
5. **`scopeHash` in the renderer.** Add a pure `snapshot-scope-hash.ts` that implements the canonical rule from the `snapshot-request.json` description using `crypto.subtle.digest("SHA-256")`:
   - compact JSON with key order `kind`, `elementRefs`, `viewUniqueId`, `includeLinks`, `fields`;
   - `elementRefs` and `fields` deduped and sorted by UTF-16 code unit;
   - `viewUniqueId` is `null` when absent.

   Its test recomputes the hash of `docs/prd/contracts/examples/snapshot-request.json` and must match the committed value, like `packages/contracts/src/snapshot-scope-hash.test.ts`. Do not import Node `crypto` into the renderer.
6. **Pure `snapshot-controller.ts`** with an injected bridge, clock, visibility source and id source, following `open-documents-controller.ts`.
   - **Start:** build the request `{expectedContext: <picked context, verbatim>, scope, fields}` and call `local.startSnapshot` with a fresh `Idempotency-Key`/`intentId`. A transport-failure retry reuses them; this is the existing mutation pattern.
   - **Polling:** while `state === "READING"` and the window is visible, call `local.getSnapshotPage` with the last `nextCursor`, starting **500 ms** after the previous reply. Pause while hidden and resume on visible.
   - **End of snapshot:** when a page has `nextCursor: null`, the snapshot is finished.
   - **Elements:** accumulate them in order, at most 10 000, which is the agent limit.
   - **Generation token:** a project change, a model change or a new run bumps a generation, and older replies are dropped.
   - **Busy guard:** one run at a time. While a run is going, "Chạy snapshot" is disabled and labelled "Đang đọc…" (reading).
   - **`SNAPSHOT_STALE` on a later page:** stop, keep **no** partial elements on screen, and show the stale message. Never merge across epochs (R2-REVIT-04).
   - **View model:**
     - `IDLE`;
     - `STARTING`;
     - `READING {read, expected}`;
     - `DONE {state: COMPLETE|PARTIAL|STALE|FAILED, coverage, epochStart, epochEnd, elements}`;
     - `ERROR {kind}`.
   - **Error kinds:**
     - `CONTEXT_MISMATCH`, which refreshes contexts once via the connection panel's next poll; no extra call;
     - `SNAPSHOT_STALE`;
     - `REVIT_BUSY`;
     - `SCOPE_UNSUPPORTED`;
     - `LOCAL_HANDSHAKE_REQUIRED`;
     - `DEVICE_NOT_ENROLLED`;
     - `NOT_FOUND` (the snapshot expired);
     - `CURSOR_INVALID`;
     - `AGENT_UNAVAILABLE`;
     - `SIGNED_OUT`;
     - `INVALID`;
     - `UNKNOWN`.
7. **Result view.** Messages go in a new `snapshot-messages.ts`, in Vietnamese and in the house tone.
   - **While reading:** a progress bar plus text "Đang đọc {read}/{expected} phần tử…" (reading {read}/{expected} elements). When `expected` is 0 the text is "Đang chuẩn bị…" (preparing). The progress is `role="progressbar"` with `aria-valuenow` and `aria-valuemax`.
   - **State banner, one message per state; status is never shown by colour alone:**
     - `COMPLETE`: "Đã đọc đủ {read} phần tử." (read all {read} elements)
     - `PARTIAL`: "Chỉ đọc được {read}/{expected} phần tử ({failed} lỗi). Kết quả chưa đầy đủ." (only read {read}/{expected}, {failed} failed; the result is incomplete). This state must never show a "complete" wording.
     - `STALE`: "Model đã thay đổi trong lúc đọc. Chạy lại snapshot." (the model changed while reading; run the snapshot again). No table is shown.
     - `FAILED`: "Không đọc được snapshot. Kiểm tra model đang mở và các field." (could not read the snapshot; check the open model and the fields). No table is shown.
   - **Error messages:**
     - `CONTEXT_MISMATCH`: "Model đã đóng hoặc không còn là cửa sổ đang hoạt động trong Revit." (the model closed or is no longer the active Revit window)
     - `REVIT_BUSY`: "Revit đang đọc một snapshot khác. Thử lại sau ít giây." (Revit is reading another snapshot; try again shortly)
     - `NOT_FOUND`: "Snapshot đã hết hạn. Chạy lại." (the snapshot expired; run again)
     - `LOCAL_HANDSHAKE_REQUIRED`: "Đang kết nối Revit, thử lại sau khi trạng thái là sẵn sàng." (connecting to Revit; try again once the status is ready)
     - the others reuse the f71 messages where they exist.
   - **Table:** shown for `COMPLETE` and `PARTIAL`.
     - **Columns:** one row per element and one column per requested field, in request order.
     - **Header:** the field identity text.
     - **Cells:** the value, with `unit` shown after numbers as its last `:`-segment or the raw TypeId (e.g. `...:millimeters-1.0.1` → `millimeters`). `null` shows "—", and an omitted parameter shows an empty cell titled "Không có tham số" (no such parameter).
     - **UniqueId:** a first column with the element's UniqueId, monospace and truncated to 12 characters, with the full value in a title.
     - **Paging:** client-side, 100 rows per page, with Previous/Next buttons and "Trang {n}/{total}" (page {n}/{total}).
     - **Accessibility:** a semantic `<table>` with `<caption>` and `scope` attributes.
   - **Metadata line:** epoch start/end and coverage counts (`expected`, `read`, `failed`, `unsupported`) under the banner.
   - **Accessibility:** a live region announces each state change once, with no announcement per poll, and every control has a label.
8. **No export, no persistence.** The table lives only in memory and is gone when the page unmounts. Add `// shortcut: no export/persist; snapshot upload and evidence come with model-check rules (P3).`.
9. **Out of scope:**
   - rules and findings, AI and chat;
   - export (CSV) and backend upload;
   - linked models, `ALL_MODEL`, `LEVEL` and `SYSTEM`;
   - a cancel button (the agent has no cancel);
   - a field picker from the model's parameter list;
   - any agent, add-in, main or contract change, except the one `onContexts` prop.

## Suggested issues
1. **`onContexts` on `RevitConnectionSection` and controller.** Tests: the callback fires with the contexts after a successful context call; it fires with `[]` when leaving `RESULT` and on a project change; the Project page behaves unchanged. Independent.
2. **`snapshot-scope-hash.ts`** with the canonical rule. Tests: the example hash matches the committed value, and the duplicated, unsorted case equals the sorted, deduped case. Independent.
3. **`snapshot-controller.ts`.** Tests with a fake clock, bridge and visibility, covering:
   - start with the picked context verbatim and a correct `scopeHash`;
   - the 500 ms tail poll, the pause while hidden and the resume;
   - the end of snapshot on `nextCursor: null`;
   - accumulation in order and the 10 000 cap;
   - the generation drop on a project, model or run change;
   - one run at a time;
   - intent reuse only on a transport retry;
   - `SNAPSHOT_STALE` on a later page clears the elements;
   - each error kind is mapped.

   Depends on 2.
4. **`ModelCheckPage`, the route registration, the model picker, the scope and fields form with validation and remembered values, and `snapshot-messages.ts`.** Tests (vitest + Testing Library):
   - signed out and no project;
   - picker labels with "(đang mở)" and the empty state;
   - the not-active hint;
   - the validation for both textareas;
   - the localStorage round trip with storage throwing;
   - "Chạy snapshot" disabled while invalid or running.

   Depends on 1 and 3.
5. **Result view:** progress, state banners, the error messages, the paged table with units, `null` and omitted cells, the metadata line and the live region. Tests:
   - each state renders its message, and `PARTIAL` never says complete;
   - `STALE`/`FAILED` show no table;
   - 250 elements give 3 pages;
   - unit formatting;
   - the live region announces once per state.

   Depends on 4.
6. **README:** a section in `revit-addin/README.md`, "Kiểm tra snapshot trên Revit thật" (checking a snapshot on real Revit), covering: open a bound model, open Model check, pick a model, use the selected elements, run, and expect `COMPLETE`. Edit the model during a long run and expect `STALE`. Depends on 5.
