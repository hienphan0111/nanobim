# Intake brief: Revit add-in skeleton connects to the agent; agent reports the Revit session state (P1)

This brief scopes one intake. Issue bodies may cite it (it is committed on the feature branch) and must also cite the PRD and contracts named below.

## Goal
1. A Revit 2025 add-in loads in Revit and connects to the local agent over a second, per-user named pipe. It says hello with its own build hash, its contract version, the Revit version and build, its process id and a session id.
2. The agent keeps a registry of the connected Revit sessions.
3. `local.localHandshake` and `local.localContext` (f68, `agent/src/NanoBIM.Agent/Methods/LocalContextMethods.cs`) then report `READY`, `RESTART_REVIT_REQUIRED`, `UNSUPPORTED` or `NO_REVIT` from that registry instead of always `NO_REVIT`.

The add-in still reads no document: `contexts` and `capabilities` stay `[]`. Snapshot, capture, focus and listModels come later.

The sandbox has no Revit, so the add-in is split as follows:
- a thin Revit-facing shell, which is only compiled;
- a Revit-free core library holding all the logic, which is unit-tested over a real local pipe.

Manual verification inside Revit is the user's job, and the README says how.

PRD:
- `06_Revit_MCP_va_thao_tac.md`:
  - "Electron và runtime boundary v2.2": "agent nối add-in bằng pipe riêng" (the agent reaches the add-in over its own pipe), "add-in build theo exact Revit lane, ví dụ 2025/2026 .NET8" (the add-in is built per exact Revit lane, e.g. 2025/2026 on .NET 8), and "mọi Revit session có PID/session/epoch riêng" (every Revit session has its own PID, session and epoch);
  - "Handshake và version skew": an `adapterBuildHash` that differs from `expectedAdapterBuildHash` gives `RESTART_REVIT_REQUIRED`;
  - "Bridge contract": named pipe agent↔add-in with frame length, messageId, deadline and an authenticated user and session, and no live Revit objects across the boundary.
- `03_Kien_truc_va_ADR.md`: the `revit-addin` row (C#, exact Revit lane, DTO only over the pipe); ADR2-01; §74.
- `19_Requirements.md` line 10: a build outside the matrix gets `UNSUPPORTED_VERSION` (here reported as the `UNSUPPORTED` state).

Contracts:
- `agent-channel-request.json`, `agent-channel-reply.json`, `agent-channel-hello-ack.json` (reused unchanged);
- `context-result.json` and `bridge-handshake-request.json` (unchanged);
- **new** `addin-channel-hello.json` (see decision 3).

## Decisions (taken for this intake; confirm or edit before running)
1. **Layout.** A new top-level `revit-addin/`, never under `agent/src`. The agent's `ArchitectureTests` scan `agent/src` for Revit references and must stay green.
   - `revit-addin/src/NanoBIM.RevitAddin.Core`: `net8.0`, no Revit or Autodesk reference. It holds the pipe client, the hello, reconnect and the build hash.
   - `revit-addin/src/NanoBIM.RevitAddin`: `net8.0-windows` with `EnableWindowsTargeting=true`.
     - It holds only the `IExternalApplication` and references the Core project.
     - Revit references come from NuGet `Nice3point.Revit.Api.RevitAPI` and `Nice3point.Revit.Api.RevitAPIUI`. Pin the newest `2025.*` versions in a new `revit-addin/Directory.Packages.props`.
     - Use `PrivateAssets=all` and never copy Revit DLLs to the output.
   - `revit-addin/tests/NanoBIM.RevitAddin.Core.Tests`: xUnit.
   - `revit-addin/Directory.Build.props` mirrors `agent/Directory.Build.props` (`TreatWarningsAsErrors`, nullable and so on).
   - **All three projects are added to `agent/NanoBIM.Agent.sln`** (solution folder `revit-addin`). The existing factory gate `dotnet test agent/NanoBIM.Agent.sln` therefore builds and tests them. Do not edit `.sandcastle/`.
   - Add an architecture test in the Core tests: Core has no `RevitAPI`/`Autodesk.` reference.
2. **Only one lane for now: Revit 2025 (.NET 8).** `NanoBIM.RevitAddin.addin` (the manifest, `Type="Application"`) has:
   - a fixed `AddInId` GUID, generated once and committed;
   - `Assembly` set to `NanoBIM.RevitAddin.dll`;
   - `VendorId` `MACHBIM`.

   Other lanes (2026 and so on) need their own build. Leave a `shortcut:` comment on the lane pin.
3. **Contract: `docs/prd/contracts/schemas/addin-channel-hello.json` (new; this must be its own issue, with manifest and validators regenerated like #395/#309).**
   - **Fields:** `channelVersion` (const 1), `adapterBuildHash` (hex64), `adapterContractVersion` (const `"2.1"`), `revitMajor` (integer ≥ 2020), `revitBuild` (string, minLength 1), `processId` (integer ≥ 1), `sessionId` (uuid) and `nonce` (hex64, like `agent-channel-hello`).
   - **Strictness:** all fields are required, with `additionalProperties: false`.
   - **The reply is the existing `agent-channel-hello-ack.json`:** `capabilities: []` and no `signature`.
   - Add an example under `contracts/examples/`.
4. **Pipe and roles.** The agent is the server of a second pipe, `mach-bim-addin-<SidHash>`. Add `PipeNames.AddinPipeShortName`/`AddinPipePath` next to the existing ones, with the same 32-hex `SidHash`.
   - It uses the same `IPipeFactory` (the same DACL: current user SID only) and a second `PipeServer` instance in `Program.cs`. That instance has its own `ChannelConnection` and its own `MethodRegistry`, which holds only `agent.ping`.
   - It allows at most 8 concurrent add-in connections, one per Revit process.
   - The add-in is the client. It uses the same framing (uint32 LE length + UTF-8 JSON, 1 MiB limit) and the same request and reply frames, and the first request must be `channel.hello` with an `addin-channel-hello` payload.
   - The Core project **links** the agent sources rather than duplicating them: `agent/src/NanoBIM.Agent/Channel/FrameCodec.cs` and `agent/src/NanoBIM.Agent/Identity/PipeNames.cs`, via `<Compile Include=... Link=...>`. If a linked file pulls in more agent types, move only what is needed and keep the agent behaviour identical.
5. **Agent adapter hello (`AdapterHelloHandler : IHelloHandler`).**
   - It validates the payload by hand, with exact keys, the patterns above and a canonical lowercase uuid. Failure gives `HELLO_INVALID`.
   - On Windows, `processId` must equal the pipe client PID (`IPeerProcessCheck`). Failure gives `PEER_MISMATCH`.
   - On success it registers `AdapterSession(sessionId, processId, revitMajor, revitBuild, adapterBuildHash, adapterContractVersion, connectedAt)` in a thread-safe `AdapterSessionRegistry`, and removes it when that connection closes. Add a close callback to `ChannelConnection` or `PipeServer` if none exists. A second hello with an already connected `sessionId` gives `HELLO_INVALID`.
   - No new error codes.
6. **Context state from the registry.** This replaces the f68 `NO_REVIT` shortcut in `LocalContextMethods`. With `expected` taken from the request or the stored handshake, and `s` the **most recently connected** session:
   - no session → `NO_REVIT`, `adapterBuildHash: null`, `processId: null`;
   - `s.revitMajor != 2025` → `UNSUPPORTED`;
   - `s.adapterBuildHash != expected` → `RESTART_REVIT_REQUIRED`;
   - otherwise → `READY`.

   **For any session:** `adapterBuildHash` is `s.adapterBuildHash`, `processId` is `s.processId`, and `adapterContractVersion` stays the caller's value. `contexts` and `capabilities` stay `[]` and `BUSY` is not produced, because the add-in has no ExternalEvent queue yet.

   Add `// shortcut: most recently connected session wins; multi-session selection comes with listModels/bindModel.` Keep the existing f68 check order and errors unchanged.
7. **Add-in core behaviour (`AdapterLink`).**
   - **Startup and connect:** `IExternalApplication.OnStartup` gathers `ControlledApplication.VersionNumber` (parsed to `revitMajor`), `VersionBuild`, `Environment.ProcessId` and a new `sessionId`. It then starts `AdapterLink.RunAsync` on a background task and returns immediately. It never blocks Revit startup and never throws into Revit: every exception is caught and logged.
   - **Hello and keep-alive:** connect to `AddinPipePath(current user SID)`, send the hello with a fresh random nonce, verify that the ack echoes the nonce and validates, then send `agent.ping` every 30 s.
   - **Reconnect:** on any failure or close, reconnect with backoff of 1 s, doubling to a cap of 30 s, with jitter. Reset to 1 s after a successful hello.
   - **Shutdown:** `OnShutdown` cancels and waits at most 2 s.
   - **Build hash:** `adapterBuildHash` is the SHA-256 (lowercase hex) of the file at the add-in assembly's `Location`, computed once.
   - **Testability:** no Revit API type crosses into Core. Core takes a plain `AdapterIdentity` record, and the SID, the pipe connector and the clock are injectable for tests.
   - **Logging:** to `%LOCALAPPDATA%\MachBIM\logs\revit-addin.log`, size-capped, never containing the nonce.
8. **README** `revit-addin/README.md`:
   - how to build;
   - where to copy the DLLs and `.addin` for Revit 2025 (`%APPDATA%\Autodesk\Revit\Addins\2025\`);
   - how to confirm `READY` by calling `local.localContext` (via the f68 path) with the add-in's own hash as `expectedAdapterBuildHash`.

   Packaging and installer are out of scope.
9. **Out of scope:**
   - reading documents, `contexts[]`, snapshot, capture, focus, listModels and bindModel;
   - the ExternalEvent queue and `BUSY`;
   - the signed manifest and the updater;
   - a Revit.exe image check on the peer;
   - lanes other than 2025;
   - the renderer UI.

## Suggested issues
1. **Contract:** `addin-channel-hello.json` plus an example, manifest and validators. Nothing depends on it at build time, but it comes first.
2. **Agent:** `AddinPipe*` names, a second pipe server, `AdapterHelloHandler`, `AdapterSessionRegistry` with removal on close. Tests: valid hello registers; bad payload gives `HELLO_INVALID`; PID mismatch (using a fake peer check) gives `PEER_MISMATCH`; a duplicate sessionId is rejected; closing removes the session; at most 8 connections.
3. **Agent:** context state from the registry (decision 6), with one test per state row, including the "most recent session wins" rule and the unchanged f68 errors. Depends on 2.
4. **Add-in Core + tests:**
   - the solution, props and linked sources;
   - `AdapterLink` connecting to an in-test pipe server;
   - a hello golden check against `addin-channel-hello.json`;
   - ack nonce mismatch → reconnect;
   - backoff sequence with a fake clock;
   - ping cadence;
   - cancellation within 2 s;
   - the architecture test.

   Depends on 1. Can run in parallel with 2.
5. **Add-in Revit shell:** the `IExternalApplication`, the `.addin` manifest, the Nice3point package pins, the README, and an end-to-end Core↔agent test that starts the real agent `PipeServer` on a temp pipe and reaches `READY` and `RESTART_REVIT_REQUIRED` through `local.localContext`. Depends on 3 and 4.
