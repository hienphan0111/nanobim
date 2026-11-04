# Intake brief: Revit API work queue and core element snapshot (P1)

This brief scopes one intake. Issue bodies may cite it (it is committed on the feature branch) and must also cite the PRD and contracts named below.

## Goal
Desktop main can start a snapshot through `local.startSnapshot` and page through it with `local.getSnapshotPage`. A snapshot is a read of element parameters from a bound Revit document. Reading happens through a new **work queue**:
1. The agent queues the work for one adapter session.
2. The add-in takes the work and runs it on Revit's thread via `ExternalEvent`, in time-budgeted chunks.
3. The add-in streams the elements back to the agent.
4. The agent stores the result and serves it in pages.

Features so far (f69–f73) give the agent the session, its open documents with epochs, and the project bindings (`contexts[]`). Snapshot builds on that: the request carries one `expectedContext` from `local.localContext`.

**There is no renderer UI in this feature.** Desktop main forwards the two methods, and a later feature adds the UI.

**Why a pull queue:** the add-in pipe is request/reply with the add-in as the client (`AdapterLink` sends one request at a time). The agent cannot call the add-in. So the agent pushes a small **notification** frame, `adapter.workAvailable`; the frame shape already exists in `agent-channel-hello-ack.json#/$defs/notificationFrame`. The add-in then asks for work with `adapter.takeWork` and sends results with `adapter.snapshotChunk`. The frame protocol does not change.

PRD:
- `06_Revit_MCP_va_thao_tac.md`:
  - § State model: snapshot states `QUEUED, READING, COMPLETE, PARTIAL, STALE, FAILED`; COMPLETE needs full required coverage and `epochStart = epochEnd`.
  - § Snapshot / identity: explicit scope `SELECTED_ELEMENTS`, `ACTIVE_VIEW`, `EXPLICIT_IDS`, while `ALL_MODEL` needs an explicit choice and a quota. The canonical scope is hashed with SHA-256. Persisted refs use UniqueId + stable document key + link instance path. Every page belongs to the same snapshot and epoch, and the cursor is scoped to the actor. An epoch change stops the read and requires a new snapshot.
  - Line ~32: "Mọi Revit API chạy trong context hợp lệ qua ExternalEvent; network thread enqueue DTO, không gọi Document trực tiếp … Snapshot chia chunk theo time budget đo tại P1; BUSY có progress, không để UI đứng lâu rồi giả completed." (Every Revit API call runs in a valid context through ExternalEvent; the network thread only enqueues DTOs and never touches Document … Snapshot is chunked by a time budget measured in P1; BUSY shows progress; the UI never hangs and then fakes completion.)
  - § Electron và runtime boundary: "chọn nhầm session trả lỗi trước ExternalEvent" (a wrong session selection errors before ExternalEvent); no live Revit objects cross the boundary.
  - § Handshake: on a hash mismatch, "mọi snapshot/capture/focus/write blocked".
- `19_Requirements.md` § R2-REVIT-04 (line ~205): snapshot pins binding, session, epoch and scope; the cursor is bound to caller and version; coverage is explicit. Required failure case: "Đổi epoch giữa trang trả SNAPSHOT_STALE, không ghép số liệu" (an epoch change between pages returns SNAPSHOT_STALE and never merges data). Fixture F-RVT-PAGING.

Contracts:
- `desktop-bridge.json` `local.startSnapshot` (payload `{path:{projectId}, header:{Idempotency-Key}, body: snapshot-request}`, result `snapshot-page`) and `local.getSnapshotPage` (payload `{path:{projectId, snapshotId}, query:{cursor?}}`, result `snapshot-page`). Both are `SCHEMA_BASELINE_NOT_IMPLEMENTED` today.
- `snapshot-request.json`, `snapshot-page.json`, `common.json#/$defs/context` and `#/$defs/scope`;
- `agent-channel-request.json`, `agent-channel-reply.json`, `agent-channel-hello-ack.json` (notification frame);
- `addin-channel-documents.json` (the epoch source);
- **new** add-in channel schemas per decision 1.

## Decisions (taken for this intake; confirm or edit before running)
1. **Contract: the add-in work channel (new, its own issue).**
   - **`adapter.workAvailable` notification.** The agent sends `{kind: "notification", type: "adapter.workAvailable", payload: {}}` on the add-in pipe. Document it in the notification frame description.
   - **`adapter.takeWork` (add-in → agent).** The payload is `{}`, and the reply result is new `addin-channel-work.json`: `{work: null | {workId (uuid), kind: "snapshot.read", documentKey, epoch (integer ≥ 0), scope (common.json scope), fields (1–100 strings), limits: {maxElements: 10000, maxBytes: 33554432}}}`, with `additionalProperties: false`.
   - **`adapter.snapshotChunk` (add-in → agent).** The payload is new `addin-channel-snapshot-chunk.json`: `{workId, seq (integer ≥ 0, consecutive from 0), elements: [snapshot-page element, at most 200], final: null | {state: COMPLETE|PARTIAL|STALE|FAILED, epochEnd, coverage}}`. The reply result is `{continue: boolean}`; `false` tells the add-in to stop the job.
   - Add an example of each. Update the method list in the `agent-channel-request.json` description.
2. **Contract: snapshot rules on the bridge (new, its own issue).**
   - **`scopeHash`.** Document the canonical form in the `snapshot-request.json` description. It is the lowercase hex SHA-256 of the UTF-8 bytes of compact JSON with keys in this order: `{"kind", "elementRefs" (deduped, ordinal-sorted), "viewUniqueId" (string or null), "includeLinks", "fields" (deduped, ordinal-sorted)}`. The `scopeHash` member itself is excluded. Add one example with its precomputed hash.
   - **Field identities.** Document the `fields` and `parameterIdentity` format: `builtin:<BuiltInParameter name>` (`^builtin:[A-Z0-9_]+$`) or `shared:<lowercase guid>`.
   - **New agent error codes,** listed in the `agent-channel-reply.json` description: `SNAPSHOT_STALE`, `CONTEXT_MISMATCH`, `REVIT_BUSY` and `SCOPE_UNSUPPORTED`. Existing codes are reused: `NOT_FOUND`, `CURSOR_INVALID`, `IDEMPOTENCY_CONFLICT`, `INVALID_REQUEST`, `LOCAL_HANDSHAKE_REQUIRED`, `DEVICE_NOT_ENROLLED`.
   - Move both bridge entries' `status` to implemented, the way #395/#401/#417 regenerated the registry, validators, manifest and counts.
3. **Agent work queue** (add-in pipe registry):
   - **Queue size:** one queue per adapter session, holding at most one work item. The add-in has one Revit thread, so a second snapshot on a busy session is rejected; see decision 4.
   - **Notifications:** the agent needs a way to write a notification frame on a given add-in connection. Add a per-connection notifier registered when the hello succeeds and removed on close. It goes through the connection's existing writer, so frames never interleave.
   - **`adapter.takeWork`** hands out the queued item once; that is the `QUEUED → READING` transition. Otherwise it returns `{work: null}`.
   - **Disconnect:** when the session closes, its work and any running read are finalised as `FAILED`.
4. **Agent `local.startSnapshot`** (desktop pipe, capability-gated like the f68 methods):
   - **Checks, in order:**
     1. strict payload shape → `INVALID_REQUEST`;
     2. `LOCAL_HANDSHAKE_REQUIRED` when there is no stored handshake for the project;
     3. `DEVICE_NOT_ENROLLED`;
     4. scope `kind` outside `{SELECTED_ELEMENTS, ACTIVE_VIEW, EXPLICIT_IDS}`, or `includeLinks: true` → `SCOPE_UNSUPPORTED`. Add `// shortcut: links, ALL_MODEL, LEVEL and SYSTEM scopes come later.`;
     5. `EXPLICIT_IDS` with an empty `elementRefs`, or the other kinds with a non-empty `elementRefs` → `INVALID_REQUEST`;
     6. the `scopeHash` differs from the canonical hash → `INVALID_REQUEST`;
     7. `expectedContext` not equal to a current context for this project → `CONTEXT_MISMATCH`. The current contexts are the f73 join: the session is READY, the binding is pushed for the project, and the document is open with the same `bindingId`, `sessionId`, `documentKey` and `revitBuild`;
     8. same context but a different `epoch` → `SNAPSHOT_STALE`;
     9. for `SELECTED_ELEMENTS` and `ACTIVE_VIEW`, the document is not the session's active document → `CONTEXT_MISMATCH`;
     10. the session already has queued or running work → `REVIT_BUSY` (retryable `true`).
   - **Idempotency:** the same `Idempotency-Key` with the same canonical payload returns the existing snapshot's current first page. The same key with a different payload gives `IDEMPOTENCY_CONFLICT`. At most 64 keys are kept, LRU.
   - **On success:** create the snapshot with `epochStart` set to the context epoch, queue the work, send `adapter.workAvailable`, and return immediately. The first page has `state: "READING"`, `elements: []`, coverage all zero and a non-null `nextCursor`. The request never blocks on Revit.
5. **Agent snapshot store and `adapter.snapshotChunk`:**
   - **Limits:** in memory, at most 4 snapshots, evicting the oldest; an evicted snapshot's work gets `{continue: false}`. A finished snapshot expires 15 minutes after it finishes.
   - **Validation:** chunks are validated by hand. The `workId` must be known and belong to this connection's session, `seq` must be the next one, and the total must stay within the elements and bytes limits. A violation gives `INVALID_REQUEST`, and the snapshot becomes `FAILED`.
   - **`final`:** it sets `state`, `epochEnd` and `coverage`. A later chunk for the same `workId` is `INVALID_REQUEST`.
   - Never log element values, UniqueIds or document keys.
6. **Agent `local.getSnapshotPage`** (desktop pipe):
   - **Checks:** the same handshake and enrolment checks as start. An unknown, expired or other-project snapshot gives `NOT_FOUND`.
   - **Pages:** at most 200 elements and at most 512 KiB of serialised elements per page, starting at the cursor offset (0 when there is no cursor).
   - **Cursor:** `v1.<base64url offset+snapshotId>.<hmac>`, an HMAC-SHA256 with a per-process random key. A cursor that is bad, forged or for another snapshot gives `CURSOR_INVALID`.
   - **While READING:** return the elements read so far, with `nextCursor` pointing at the new offset, which may be the same offset with no elements. When finished, `nextCursor` is `null` after the last element.
   - **Staleness:** when the document's current epoch (from `adapter.documents`) differs from the snapshot's `epochStart`, a page request gives `SNAPSHOT_STALE` and returns no data. That includes a snapshot finished as `COMPLETE`, and a closed document.
   - **`localContext` BUSY:** `local.localContext` reports `state: "BUSY"` while the chosen session has queued or running work; `contexts[]` is unchanged. Progress is `coverage.read` / `coverage.expected` on the pages.
7. **Add-in Core:**
   - **`AdapterLink` notifications:** the link surfaces notification frames (today `ReadLoopAsync` drops them) as an event, and the session loop wakes on them.
   - **Work loop:** call `adapter.takeWork` after every successful hello, on every `adapter.workAvailable`, after each finished job, and on each ping tick. The ping tick covers a lost notification.
   - **`RevitWorkQueue`:** holds the current job and calls an injected `IRevitDispatcher.Raise()`. On Revit's thread the shell calls `queue.RunSlice(budget)`.
   - **`SnapshotJob`** runs over an injected `ISnapshotReader` with methods `Resolve(scope) → refs, expected` and `Read(ref, fields) → element | failure`:
     - **Slices:** each slice reads until the time budget is spent (default 50 ms, with `// shortcut: 50 ms default; measure on real models and tune (06 §32).`), then re-raises.
     - **Chunks:** at most 200 elements and 512 KiB per chunk, sent with `SendRequestAsync` off Revit's thread, at most one chunk in flight.
     - **Limits:** reading stops at `maxElements` or `maxBytes` with `PARTIAL`. A single element over 256 KiB counts as `failed`.
     - **Coverage:** `expected` is the resolved count; `read` counts emitted elements; `failed` counts refs not found and read errors; `unsupported` stays 0, reserved for linked occurrences.
     - **Final state:**
       - COMPLETE when `read == expected`, `failed == 0` and the epoch is unchanged;
       - STALE when the document's epoch changed while reading (from `DocumentTracker`), checked after each slice;
       - PARTIAL when a limit was hit or `failed > 0`;
       - FAILED when the document closed, it was not active for SELECTED_ELEMENTS or ACTIVE_VIEW, an unknown `builtin:` name was requested, or the agent replied `continue: false`.
   - **Errors and logging:** never throw into Revit, and log only counts and codes.
8. **Revit shell** (lane-neutral, all five lanes):
   - **The handler:** `ExternalEvent.Create` in `OnStartup`, with an `IExternalEventHandler` that calls `RunSlice`. Its `Execute` catches everything.
   - **Scope resolution:**
     - `SELECTED_ELEMENTS`: `ActiveUIDocument.Selection.GetElementIds()`;
     - `ACTIVE_VIEW`: `new FilteredElementCollector(doc, activeView.Id).WhereElementIsNotElementType()`. A given `viewUniqueId` must equal the active view's UniqueId, otherwise the job is FAILED;
     - `EXPLICIT_IDS`: `doc.GetElement(uniqueId)`.
     - The document is found by matching `documentKey` through the f72 `DocumentTracker` handles.
   - **Values:**
     - `String` → string;
     - `Integer` → number;
     - `Double` → `UnitUtils.ConvertFromInternalUnits(value, p.GetUnitTypeId())`, with `unit` set to `GetUnitTypeId().TypeId`;
     - `ElementId` → the referenced element's UniqueId, or `null`;
     - no value → `null`;
     - a field the element does not have is omitted.
   - **Identities:** `builtin:` maps through `Enum.TryParse<BuiltInParameter>`, and `shared:` through `element.get_Parameter(Guid)`.
   - **Element output:** `uniqueId`, `documentKey`, `linkInstancePath: []`.
   - **Compatibility:** use only APIs present in 2022 through 2027, with `#if` only where unavoidable, and never `ElementId.IntegerValue`.
9. **Desktop main:**
   - **Forwarding:** forward `local.startSnapshot` (mutation, same header/Idempotency-Key path as `local.localHandshake`) and `local.getSnapshotPage` (read) through `local-forwarder` and the `agent-link` capability list.
   - **Bindings:** push project bindings before `startSnapshot`, reusing the f73 push.
   - **Result checks:** validate results against `snapshot-page` and fail the link on a protocol violation.
   - **Error mapping:**
     - 409: `SNAPSHOT_STALE`, `CONTEXT_MISMATCH`, `REVIT_BUSY` (retryable), `IDEMPOTENCY_CONFLICT`;
     - 400: `SCOPE_UNSUPPORTED`, `CURSOR_INVALID`;
     - 404: `NOT_FOUND`;
     - otherwise as in f68.
10. **Out of scope:**
    - the renderer UI;
    - linked models (`includeLinks`), plus the `ALL_MODEL`/`LEVEL`/`SYSTEM` scopes;
    - cancel;
    - persisting snapshots across agent restarts;
    - capture and focus;
    - the backend upload of snapshots;
    - `local.listModels`/`local.bindModel`;
    - tuning the time budget on real models.

## Suggested issues
1. **Contract: add-in work channel:** `addin-channel-work.json`, `addin-channel-snapshot-chunk.json`, the `adapter.workAvailable` notification, examples, method list, plus the regenerated manifest and validators. Independent.
2. **Contract: snapshot bridge rules:** the canonical `scopeHash` with a hashed example, the field-identity format, the new error codes, bridge statuses, and the regenerated registry and counts. Independent.
3. **Agent: per-session work queue, notification push and `adapter.takeWork`.** Tests:
   - one item per session;
   - take-once;
   - the notification is written on the right connection and never interleaves with a reply;
   - disconnect fails the work.

   Depends on 1.
4. **Agent: snapshot store, `local.startSnapshot` and `adapter.snapshotChunk`.** Tests:
   - one test per check in decision 4, in order;
   - idempotent replay and conflict;
   - chunk validation (seq, ownership, limits, post-final);
   - eviction gives `continue: false`;
   - nothing sensitive is logged.

   Depends on 2 and 3.
5. **Agent: `local.getSnapshotPage`,** covering:
   - page limits;
   - the HMAC cursor and `CURSOR_INVALID`;
   - READING tail paging;
   - `SNAPSHOT_STALE` on an epoch change and on document close;
   - `NOT_FOUND` on expiry;
   - `localContext` BUSY.

   Results validate against `snapshot-page`. Depends on 4.
6. **Add-in Core: notifications in `AdapterLink`, the work loop, `RevitWorkQueue` and `SnapshotJob`,** tested with a fake reader, dispatcher and clock:
   - time-budget slicing;
   - chunk limits;
   - one chunk in flight;
   - every final-state rule;
   - a lost notification recovered on the ping tick.

   Depends on 1.
7. **Revit shell: the `ExternalEvent` handler and the Revit `ISnapshotReader`,** compiled for all five lanes. ShellTests check that the event is created in `OnStartup` and that no `IntegerValue` is used. Depends on 6.
8. **Main: forwarding `local.startSnapshot` and `local.getSnapshotPage`,** covering capability, the bindings push before start, result validation and error mapping. Depends on 2, 4 and 5.
9. **End-to-end test:** real agent pipes, with Core `SnapshotJob` over a fake reader. `startSnapshot` → pages → `COMPLETE`, and an epoch change gives `STALE` and then `SNAPSHOT_STALE` on the next page. Add a README note in `revit-addin/README.md` on running a snapshot from a dev call. Depends on 5 and 6.
