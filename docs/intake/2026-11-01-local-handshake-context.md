# Intake brief: agent serves local.localHandshake and local.localContext; desktop main forwards them (P1)

This brief scopes one intake. Issue bodies may cite it (it is committed on the feature branch) and must also cite the PRD and contracts named below.

## Goal
The C# agent (`agent/src/NanoBIM.Agent`) gains two channel methods, `local.localHandshake` and `local.localContext`. Desktop main forwards the bridge methods of the same names from the renderer to the agent over the existing verified channel (`apps/desktop/src/main/agent-link.ts`).

No Revit add-in exists yet, so the agent always reports `state: "NO_REVIT"`. This feature lays the transport and DTO path that snapshot, capture and focus (P1/P3) will build on. No renderer UI is in scope.

Contracts (locked, do not change shapes):
- `docs/prd/contracts/desktop-bridge.json` entries `local.localHandshake` and `local.localContext`. Payload schemas are `{header, body}` and `{path, header, body}`; the result is `context-result.json`. `packages/bridge-core` already validates bridge payloads against these schemas (`dispatch.ts`, 400 `VALIDATION_FAILED`).
- `local-openapi.yaml` `POST /bridge/handshake` (`localHandshake`) and `POST /projects/{projectId}/context` (`localContext`). This is the DTO projection only. The dev HTTP façade stays out of scope.
- Schemas `bridge-handshake-request.json`, `context-request.json`, `context-result.json`, `common.json#/$defs/context`, `agent-channel-request.json`, `agent-channel-reply.json`.

PRD:
- `22_Electron_desktop_va_IPC.md`: "desktop main ánh xạ local.* registry vào named pipe use case … localHandshake là lệnh agent kiểm context/build của adapter, không nhầm hai bước" with `channel.hello`.
- `06_Revit_MCP_va_thao_tac.md` §113: the handshake DTO and `RESTART_REVIT_REQUIRED` on a hash mismatch.
- `03_Kien_truc_va_ADR.md` §74: `adapterBuildHash == expectedAdapterBuildHash`.

## Decisions (taken for this intake; confirm or edit before running)
1. **Channel method names equal the bridge method names.** These are `local.localHandshake` and `local.localContext`. Both are capability-gated exactly like `agent.setDeviceCredential`:
   - main adds them to hello `requestedCapabilities`;
   - the agent adds them to `HelloHandler.SupportedCapabilities`;
   - main treats a capability missing from the ack as unsupported.
2. **Agent channel payloads (main strips the bridge envelope):**
   - **`local.localHandshake`:** the payload is exactly the bridge `body`, which is a `bridge-handshake-request`.
   - **`local.localContext`:** the payload is exactly the bridge `body`, which is a `context-request` `{projectId}`. Main first checks that `path.projectId === body.projectId`. On a mismatch main answers 400 `VALIDATION_FAILED` and does not call the agent.
   - **`Idempotency-Key`:** main validates it via the schema but never forwards it. Both methods are side-effect-free reads (see 4), so they bypass the dispatcher intent store.
3. **Agent validation:** the agent re-validates every payload by hand, like `DeviceCredentialMethods.Parse`. It requires exact key sets (`additionalProperties: false`), the hex-64 patterns, `nonce` with at least 16 characters, and `projectId` as a canonical lowercase UUID. Any violation throws `InvalidPayloadException`, which the agent replies to with `INVALID_REQUEST`.
4. **Agent handshake semantics:**
   - **Build hash check:** `workerBuildHash` must equal the agent's own `IBuildHashProvider.BuildHash`. Otherwise the agent replies with error `AGENT_BUILD_HASH_MISMATCH` (an existing code).
   - **What it remembers:** on success the agent stores `(expectedAdapterBuildHash, adapterContractVersion)` keyed by `projectId`, in memory. This is in-process only, keeps at most 64 projects, evicts the oldest, and is lost on restart.
   - **Repeated handshakes:** a repeated handshake for the same project overwrites the stored values. This is the only state, and it is idempotent.
5. **Agent context semantics:** `local.localContext` answers from the stored handshake for that `projectId`. With no stored handshake for the project, the agent replies with error `LOCAL_HANDSHAKE_REQUIRED` (new code).
6. **The result for both methods** is a `context-result`, identical in shape for both:
   - `contractVersion: "2.1"`;
   - `deviceId`: from `DeviceCredentialStore`. With no credential set, the agent replies with error `DEVICE_NOT_ENROLLED` (new code) instead of inventing an id;
   - `state: "NO_REVIT"`, `contexts: []`, `capabilities: []`;
   - `checkedAt`: UTC `yyyy-MM-ddTHH:mm:ss.fffZ` from an injectable clock;
   - `workerBuildHash`: the agent's own hash;
   - `expectedAdapterBuildHash` and `adapterContractVersion`: from the request or the stored handshake;
   - `adapterBuildHash: null`, `processId: null`.

   Add `// shortcut: no Revit add-in yet, always NO_REVIT; replace when the add-in pipe lands.` at the point where the agent builds the result.
7. **New agent error codes:** `LOCAL_HANDSHAKE_REQUIRED` and `DEVICE_NOT_ENROLLED`, both non-retryable.
   - Handlers signal them through a small typed exception carrying the code. It is mapped in `ChannelConnection` the same way as `InvalidPayloadException`.
   - Append both codes to the error-code list in the `description` of `agent-channel-reply.json`. This changes the description text only, not the schema shape.
8. **Main mapping:** a `local-forwarder` handler in `apps/desktop/src/main`, registered in the dispatcher `handlers` map for exactly these two methods, maps the outcomes as follows.
   - **Agent not ready, or capability not granted:** 503 `AGENT_UNAVAILABLE`, retryable true. Not ready means `agentState` other than `READY`.
   - **Error codes:**
     - `AGENT_BUILD_HASH_MISMATCH` → 409, same code;
     - `LOCAL_HANDSHAKE_REQUIRED` → 409, same code;
     - `DEVICE_NOT_ENROLLED` → 409, same code;
     - `INVALID_REQUEST` → 400 `VALIDATION_FAILED`;
     - `DEADLINE_EXCEEDED` and `BACKPRESSURE` → 503 `AGENT_UNAVAILABLE`, retryable true;
     - anything else → 503 `AGENT_UNAVAILABLE`, retryable false.
   - **Success:** a result must validate against `context-result`. If it does not, main treats it as a protocol violation, the same as the credential path: it fails the link as `incompatible` with reason `PROTOCOL_VIOLATION` and answers 503 `AGENT_UNAVAILABLE`.
   - **Deadline:** 5 s per request, like `CREDENTIAL_DEADLINE_MS`.
   - **Logging:** main never logs the nonce or payload values, only the method and the outcome code.
9. **Out of scope:**
   - renderer UI;
   - real Revit detection, the add-in pipe, and `RESTART_REVIT_REQUIRED` and `BUSY` logic;
   - signed release manifest lookup of `expectedAdapterBuildHash`. The caller supplies it for now;
   - the dev HTTP façade;
   - `startSnapshot`, `getSnapshotPage` and `listModels`.

## Suggested issues
1. **Agent:** `local.localHandshake` and `local.localContext` methods, the capabilities, the typed error codes, and the `agent-channel-reply.json` description. Tests (xUnit):
   - a valid handshake yields a result whose JSON validates against `context-result.json`, so the contract file must be loaded in the test;
   - a hash mismatch fails with the right code;
   - context without a prior handshake fails with `LOCAL_HANDSHAKE_REQUIRED`;
   - with no device credential, the call fails with `DEVICE_NOT_ENROLLED`;
   - a payload with an extra key, a short nonce or a non-canonical UUID fails with `INVALID_REQUEST`;
   - the 65th project evicts the oldest one;
   - the capability is granted only when requested.
2. **Desktop main:** the local forwarder, the capability request in `agent-link.ts`, and dispatcher registration. Depends on 1. Tests (vitest, fake channel):
   - payload stripping (body only, no Idempotency-Key);
   - the path and body `projectId` mismatch gives 400 with no agent call;
   - every mapping row in decision 8;
   - an invalid result fails the link;
   - `AGENT_UNAVAILABLE` when the agent is not ready or the capability is missing;
   - logs contain no nonce.
