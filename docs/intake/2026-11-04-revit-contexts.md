# Intake brief: fill context-result.contexts[] from project bindings matched to open Revit documents (P1)

This brief scopes one intake. Issue bodies may cite it (it is committed on the feature branch) and must also cite the PRD and contracts named below.

## Goal
`local.localHandshake` and `local.localContext` return `contexts: []` today (`agent/src/NanoBIM.Agent/Methods/LocalContextMethods.cs`). `common.json#/$defs/context` requires a real `bindingId`, and the PRD forbids placeholder values. This feature gives the agent the project's model bindings, so that it can return one real context per open document that matches a binding:

`{bindingId, sessionId, documentKey, epoch, revitBuild}`

This is the prerequisite for snapshot, whose `snapshot-request.expectedContext` is a `context`.

Approach:
1. Desktop main already reaches the backend with the user's token through `createBackendForwarder`.
2. Before it forwards `local.localHandshake` or `local.localContext`, main lists the project's bindings via an internal `shared.listModels` call and pushes them to the agent over a new pipe-level method, `agent.setProjectBindings`. This works the same way as `agent.setDeviceCredential`.
3. The agent joins those bindings with the open documents that f72 already tracks per adapter session.

No bridge contract changes: `local.*` payloads and results keep their shapes.

PRD:
- `06_Revit_MCP_va_thao_tac.md`:
  - § "Bridge contract": "Không gán giá trị giả để đủ schema" (never assign fake values just to satisfy a schema);
  - § "Handshake và version skew": context basic is for diagnosis only, and snapshot, capture, focus and write are blocked when the hashes differ;
  - § State model: binding states.
- `04_Du_lieu_va_versioning.md`: `DocumentSession` (epoch monotonic within a session).
- `19_Requirements.md` § R2-REVIT-03: stable identity; a name or path is never the key.
- `22_Electron_desktop_va_IPC.md`: main mediates every backend call, and the agent never receives the user token.

Contracts:
- `common.json#/$defs/context`, `context-result.json`, `model-list.json`, `model-binding.json`;
- `agent-channel-request.json`/`agent-channel-reply.json`;
- pattern to copy: `agent-device-credential-set.json`;
- **new** `agent-project-bindings.json` (decision 1).

## Decisions (taken for this intake; confirm or edit before running)
1. **Contract `docs/prd/contracts/schemas/agent-project-bindings.json` (new, its own issue).** This is a pipe-level payload, not a catalog operation.
   - **Shape:** `{projectId (uuid), bindings: [{bindingId (uuid), identityKind (STANDALONE|CENTRAL|CLOUD|SESSION_ONLY), documentKey (1–512)}]}`, with at most 1000 bindings and `additionalProperties: false`.
   - **The reply** result is `{}`.
   - Add an example, and append the method name to the agent-channel documentation the same way as the credential methods.
2. **Agent: `agent.setProjectBindings`** on the **desktop pipe** only, capability-gated in hello like `agent.setDeviceCredential`.
   - **Validation:** by hand, with exact keys, the limits and a canonical lowercase uuid. A duplicate `bindingId`, or a duplicate `(identityKind, documentKey)`, gives `INVALID_REQUEST`.
   - **Storage:** in a new `ProjectBindingStore`, in memory, keyed by `projectId`, with at most 64 projects (least recently written evicted, like `LocalHandshakeStore`). It replaces the project's list atomically, and an empty list clears the project.
   - **Privacy:** binding ids and keys are never logged.
3. **Agent: the contexts join** in `LocalContextMethods`, for both handshake and context.
   - **The join:** with `bindings` from `ProjectBindingStore` for the request's project (missing means none), every connected adapter session that is **individually READY** is included. Individually READY means the session's `revitMajor` is in the support matrix and its `adapterBuildHash` equals the request's expected hash.
   - **One context per match:** each open document of an included session whose `(identityKind, documentKey)` matches a binding yields one context: `{bindingId, sessionId, documentKey, epoch, revitBuild: session.revitBuild}`.
   - **Excluded:** `SESSION_ONLY` documents are never matched.
   - **Order:** by session connection order, then `documentKey` ordinal.
   - **Unchanged:** the top-level state, hash and pid fields keep the f69 "most recent session" rule.
   - **Removal:** delete the f68/f69 "always []" shortcut comment for contexts.
4. **Desktop main:**
   - **The push:** in `local-forwarder` (or a small helper beside it, wired in `dispatcher.ts`), before forwarding `local.localHandshake` or `local.localContext` for `projectId` P:
     1. list P's bindings by calling the backend forwarder internally with a `shared.listModels` command: path `{projectId: P}`, `limit` 100, following `nextCursor` for at most 10 pages;
     2. send `agent.setProjectBindings {projectId: P, bindings}`, mapping each item `id` to `bindingId`;
     3. then forward the original method.
   - **Fail closed:** if listing fails (no token, a 4xx/5xx, a timeout, or the 10-page cap without the end), main pushes `bindings: []` for P, so the agent drops stale matches, and still forwards. A push failure (`UNSUPPORTED` or an agent error) is logged as `local.bindings <code>` and does not block the forward.
   - **Cache:** cache P's listed bindings in main for **30 s**, keyed by `(userId, projectId)`. Invalidate P's entry when a `shared.bindModel` for P succeeds through the dispatcher, and clear the whole cache on sign-out.
   - **Capability:** main requests `agent.setProjectBindings` in hello. Without it main skips the push, and the agent then returns `contexts: []`.
   - **Privacy:** documentKeys and binding ids are never logged.
5. **Renderer (f71 Revit connection panel):** when a `RESULT` has `contexts.length > 0`, show "Đang khớp {n} model của dự án." (matching {n} of the project's models). When it is READY with `contexts.length === 0`, show "Chưa có model nào của dự án đang mở." (none of the project's models is open). Do not render documentKey or bindingId. Keep everything else as it is.
6. **Out of scope:**
   - snapshot, capture and focus;
   - agent-side backend calls; the agent never gets the user token;
   - `local.listModels`/`local.bindModel`;
   - lineage UI;
   - stale and mismatch binding states beyond exact key equality;
   - linked models.

## Suggested issues
1. **Contract:** `agent-project-bindings.json` plus an example, docs, manifest and validators. Independent.
2. **Agent:** `agent.setProjectBindings`, `ProjectBindingStore` and the capability. Tests: validation (duplicates, limits, uuid), atomic replace, an empty list clears, eviction at 65 projects, the capability granted only when requested. Depends on 1.
3. **Agent:** the contexts join (decision 3). Tests:
   - a match yields an exact context, validated against `context-result.json`;
   - `SESSION_ONLY` is never matched;
   - a session that is not individually READY (hash mismatch, unsupported year) is excluded;
   - multiple sessions keep their order;
   - no bindings means `[]`.

   Depends on 2.
4. **Main:** listing bindings, the push before the forward, the 30 s cache with invalidation on bindModel and sign-out, the fail-closed empty push, and the capability request. Tests use a fake backend forwarder and a fake channel, and cover paging and the cap, failures, cache hits, invalidation, and a log check that no key or id appears. Depends on 2.
5. **Renderer:** the panel's matched-count messages (decision 5), with tests. Depends on 3 and 4 for the end-to-end meaning; it can be built on the existing types.
6. **End-to-end test over real pipes**, extending the f72 rig: push bindings, add a tracked document, and expect `local.localContext` to return a context. Add a README note. Depends on 3.
