# Intake brief: the Revit add-in reports open documents; the project Models page lists and binds them (P1)

This brief scopes one intake. Issue bodies may cite it (it is committed on the feature branch) and must also cite the PRD and contracts named below.

## Goal
The add-in (f69/f70, `revit-addin/`) tracks the documents open in its Revit session. For each document it records a stable `documentKey`, the `identityKind`, the title, a per-document `epoch`, and whether the document is active, and it pushes that list to the agent over the add-in pipe.

The agent keeps the list per adapter session and serves a new read-only bridge method, `local.listOpenDocuments`. Desktop main forwards it.

The project Models page (`apps/desktop/src/renderer/pages/project-models*`) shows a section "Đang mở trong Revit" (open in Revit). Each open document is marked when it already has a binding in this project (from `shared.listModels`). Otherwise the user can bind it with the existing backend `shared.bindModel`.

**Why not `contexts[]`:** `context-result.contexts[]` stays `[]`. `common.json#/$defs/context` requires a real `bindingId`, and the PRD forbids placeholder values ("Không gán giá trị giả để đủ schema": never assign fake values just to satisfy a schema, `06` § Bridge contract). The agent does not know backend bindings yet. Filling `contexts[]` is a later feature, once the agent can resolve bindings.

PRD:
- `19_Requirements.md` § R2-REVIT-03 (line ~199): "ModelBinding dùng stable identity resolver, lineage và session; không dùng tên/path làm khóa duy nhất" (ModelBinding uses a stable identity resolver, lineage and session; never a name or path as the unique key). Also: "Hai file cùng tên không gộp; Save As/copy yêu cầu giải quyết lineage" (two files with the same name never merge; Save As/copy requires lineage resolution).
- `04_Du_lieu_va_versioning.md`: `DocumentSession` (epoch monotonic within a session, never compared across sessions).
- `06_Revit_MCP_va_thao_tac.md`:
  - § State model: model binding states;
  - § Snapshot/identity: closed, unsaved, multi-open, Save As and copy each need their own fixtures;
  - § Electron và runtime boundary: no live Revit objects across the boundary.
- The earlier brief `docs/intake/2026-10-27-backend-models.md`, describing how the backend `bindModel` behaves (conflict, `DEVICE_SESSION_INVALID`, `project.manage`).

Contracts:
- `addin-channel-hello.json`, `agent-channel-request.json`, `agent-channel-reply.json`;
- `desktop-bridge.json` `shared.listModels` and `shared.bindModel`;
- `model-bind.json`: `deviceSessionId` is the enrolled **device id**, which is what the backend checks;
- `model-binding.json`, `model-list.json`;
- **new** schemas per decisions 1 and 2.

## Decisions (taken for this intake; confirm or edit before running)
1. **Contract `addin-channel-documents.json` (new, its own issue).**
   - **The request:** the add-in sends `adapter.documents` on the add-in pipe with payload `{documents: [...]}` holding at most 64 items. Each item is `{documentKey (1–512), identityKind (STANDALONE|CENTRAL|CLOUD|SESSION_ONLY), displayName (1–255), epoch (integer ≥ 0), active (boolean)}`, with `additionalProperties: false` everywhere.
   - **Payload rules:** at most one item has `active: true`, and each `documentKey` appears at most once. The agent enforces both, because the schema cannot.
   - **The reply** result is `{}`.
   - Add an example.
2. **Contract: bridge entry `local.listOpenDocuments` plus `open-document-list.json` (new, its own issue).**
   - **The entry:** `target: "local"`, `mutation: false`, payload `{}` (strict empty object), phase P1.
   - **The result:** `{deviceId (uuid), items: [{sessionId (uuid), revitMajor (integer), documentKey, identityKind, displayName, epoch, active}]}`, with at most 512 items and `additionalProperties: false`.
   - Regenerate the bridge registry, validators, manifest and counts, as #395/#401/#417 did.
3. **documentKey derivation.** This is a pure function in add-in Core over a plain DTO, unit-tested; no Revit type reaches Core. Rules, in order:
   - **Excluded:** family documents (`IsFamilyDocument`) and linked documents (`IsLinked`) are never listed.
   - **Cloud model** (`IsModelInCloud`): `cloud:<projectGuid>/<modelGuid>` from `GetCloudModelPath()`, kind `CLOUD`.
   - **Workshared, not cloud:** `central:<WorksharingCentralGUID>`, kind `CENTRAL`.
   - **Saved standalone** (non-empty `PathName`): `standalone:<ProjectInformation.UniqueId>`, kind `STANDALONE`. Add `// shortcut: Save As copies share ProjectInformation.UniqueId; the backend conflict + lineage resolution handles it (R2-REVIT-03).`
   - **Never saved:** `session:<sessionId>:<n>`, where `n` is a per-session counter, kind `SESSION_ONLY`.
   - **Privacy:** keys never contain a file path or title. Keys and titles are never logged.
   - **API check:** the APIs used must exist in every lane (2022 through 2027). The implementer checks them against the pinned Nice3point packages and uses `#if` per lane only where unavoidable.
4. **Revit shell event wiring** (lane-neutral, in shared `App.cs` or a new shared file):
   - **Events:** subscribe to `DocumentOpened`, `DocumentCreated`, `DocumentClosing`/`DocumentClosed`, `DocumentSavedAs`, `DocumentChanged` and `ViewActivated`, and unsubscribe in `OnShutdown`.
   - **Handlers:** they run on Revit's thread, where API access is valid. They only read the metadata above into DTOs and hand them to Core. They never block, and an exception is caught and logged.
   - **Epoch:** it starts at 0 when a document opens and increments on each `DocumentChanged` for that document. It is monotonic per document within the session.
   - **Active document:** the document of the last `ViewActivated` event, if it is listed.
5. **Add-in Core `DocumentTracker`:**
   - it holds the current list, thread-safe;
   - after a change, it sends the **full** list as `adapter.documents` debounced by 250 ms, and also right after every successful hello (reconnect);
   - it sends at most one request in flight; a newer list replaces a pending one;
   - a send failure goes through the existing `AdapterLink` reconnect path;
   - more than 64 documents keeps the active document plus the 63 most recently changed, and logs only the count.
6. **The agent:**
   - **`adapter.documents`:** a method on the **add-in pipe** registry only. It validates by hand, with exact keys, the limits, and the uniqueness and single-active rules; failure gives `INVALID_REQUEST`. It stores the list on that connection's `AdapterSession` and replaces it atomically. When the connection closes, the session and its list are removed (already the case). The method requires a prior hello on that connection, which is already guaranteed by the channel.
   - **`local.listOpenDocuments`:** a method on the **desktop pipe**, capability-gated like the f68 methods.
     - **Order and errors:** it returns `DEVICE_NOT_ENROLLED` (409, existing code) when no credential is set. Otherwise it returns `deviceId` from the credential store and the items from every connected session, ordered by session connection order and then title (ordinal).
     - **Not gated:** it does not require a handshake or the expected-hash check; this is read-only diagnostics.
   - Keys and titles are never logged.
7. **Desktop main:**
   - **Forwarding:** extend the f68 `local-forwarder` and `agent-link` capability list for `local.listOpenDocuments`. It is a read, so no intent store, and it is enabled only while signed in like the other `local.*` methods.
   - **Checks:** validate the result against `open-document-list` and fail the link on a protocol violation.
   - **Errors:** the mapping is the same as f68 (409, 400, 503 `AGENT_UNAVAILABLE`).
8. **Renderer, project Models page:** a section "Đang mở trong Revit" built on a new pure controller with tests.
   - **Polling and matching:** it loads `local.listOpenDocuments` when the page mounts, then every 15 s while visible (the f71 cadence). It joins the items with `shared.listModels` by `(identityKind, documentKey)` and shows each item as:
     - "Đã gắn vào dự án này" (already bound to this project), or
     - "Chưa gắn" (not bound) with a "Gắn vào dự án" (bind to project) button.
   - **Binding:** the button sends `shared.bindModel` `{documentKey, identityKind, deviceSessionId: deviceId, displayName}` with the existing mutation and intent pattern, then refreshes `shared.listModels`.
   - **SESSION_ONLY rows:** they show "Lưu file trước khi gắn" (save the file before binding) with the button disabled.
   - **Error messages, inline:**
     - backend 409 conflict, bound elsewhere: "Model này đã gắn với dự án khác." (this model is already bound to another project);
     - 403: "Bạn không có quyền quản lý dự án." (you do not have permission to manage the project);
     - 422 `DEVICE_SESSION_INVALID`: "Thiết bị chưa đăng ký hoặc đã hết hạn." (the device is not enrolled or has expired);
     - agent errors: reuse the f71 messages.
   - **Display:** the epoch and active flag appear as small secondary text, and the documentKey is never shown.
   - **Accessibility:** a live region for state changes, and every control has a label.
9. **Out of scope:**
   - filling `contexts[]` and agent-side binding resolution;
   - `local.listModels`/`local.bindModel`;
   - snapshot, capture and focus;
   - lineage resolution UI (Save As/copy beyond the backend conflict);
   - the ExternalEvent queue and `BUSY`;
   - linked models;
   - an unbind/rebind UI.

## Suggested issues
1. **Contract `addin-channel-documents.json`** plus an example. Independent.
2. **Contract: the `local.listOpenDocuments` bridge entry and `open-document-list.json`**, plus registry, validators and examples. Independent.
3. **Core: the documentKey derivation function and `DocumentTracker`** (debounce, full-list send, resend after hello, cap 64), tested over the in-test pipe server. Depends on 1.
4. **Revit shell event wiring** (decision 4), compiled for all five lanes. Add a ShellTests check that the event handlers are subscribed and unsubscribed. Depends on 3.
5. **Agent: `adapter.documents` and the per-session document store.** Tests: validation, the single-active and uniqueness rules, atomic replace, removal on close. Depends on 1.
6. **Agent: `local.listOpenDocuments` and its capability.** Tests: `DEVICE_NOT_ENROLLED`, ordering, multiple sessions, result validates against the schema. Depends on 2 and 5.
7. **Main: forwarding `local.listOpenDocuments`** (capability, read path, result validation, error mapping). Depends on 2 and 6.
8. **Renderer: the open-documents controller and the section on the Models page**, including bind, errors and the SESSION_ONLY disabled state. Depends on 7.
9. **An end-to-end test** from Core `DocumentTracker` to agent `local.listOpenDocuments` over real pipes, extending the f69 rig, plus a README note in `revit-addin/README.md` on how to see open documents on the Models page. Depends on 4 and 6.
