# Intake brief: C# agent scaffold and the desktop-agent pipe channel (PRD 22, PRD 06)

This brief scopes one intake. Issue bodies may cite it (it is committed on the feature branch) and must also cite the PRD and contracts named below.

## Goal
Create the local agent, `agent/NanoBIM.Agent.sln`, as a .NET project that listens on the per-user named pipe and completes the `agent-channel-hello` handshake with the existing TypeScript client in `packages/agent-channel`. This is the first C# code in the repo. Once `agent/NanoBIM.Agent.sln` exists, the factory gate starts running `dotnet test` (`.sandcastle/factory.config.mts`). The sandbox image has `dotnet-sdk-8.0`.

`packages/agent-channel` already defines the TypeScript side:
- `frame-codec.ts`: a uint32 little-endian length, then UTF-8 JSON, with a limit of `MAX_FRAME_BYTES = 1_048_576`.
- `channel-client.ts`: the client owns a numeric `requestId` counter starting at 1. A reply carries the same `requestId`. A frame with `kind: "notification"` has no `requestId`.
- `hello.ts`: `createHello` and `verifyHelloAck`, which checks the nonce echo and the agent build hash.
- `pipe-name.ts`: `\\.\pipe\mach-bim-agent-<first 32 hex of sha256(SID)>`.
- `peer-verify.ts`.

The schemas `agent-channel-hello.json` and `agent-channel-hello-ack.json` (with `$defs.notificationFrame`) are locked. **The shape of a request and its reply beyond `requestId` is not locked.** Issue 1 locks it.

PRD:
- `22_Electron_desktop_va_IPC.md`, section "Main → agent và agent → add-in":
  - a named pipe, ACL limited to the current SID, no Session 0, one agent per user;
  - framing and its limits; the hello is metadata/challenge only;
  - credentials never in the pipe name or the command line.
- `06_Revit_MCP_va_thao_tac.md`, section "Electron và runtime boundary v2.2": the agent is independent of Revit and never loads RevitAPI.dll.
- `18_Decisions_risks_migration.md`: DEC2-19, DEC2-20 (the signature stays optional).

## Decisions (taken for this intake; confirm or edit before running)
1. **Target `net8.0`** (user choice, 2026-10-25). The PRD proposes .NET 10, and moving there later is a TargetFramework change.
   - **Packages:** only the test stack (xunit, Microsoft.NET.Test.Sdk, xunit.runner.visualstudio) plus `System.Text.Json` from the BCL.
   - **Versions:** pinned in `agent/Directory.Packages.props` (central package management) with `<Nullable>enable</Nullable>`, `<TreatWarningsAsErrors>true</TreatWarningsAsErrors>` and `<AnalysisLevel>latest</AnalysisLevel>`.
   - **Revit:** no Revit references.
2. **Lock the request and reply frames** (issue 1, contracts only). Add schemas `agent-channel-request.json` and `agent-channel-reply.json`:
   - **Request:** `{ requestId: integer ≥ 1, method: string (pattern ^[a-z]+\.[A-Za-z]+$, ≤ 200), payload: any JSON }`.
   - **Reply:** either `{ requestId, ok: true, result: any JSON }` or `{ requestId, ok: false, error: error.json }`.
   - **Handshake = the first request:** `method: "channel.hello"`, whose `payload` is `agent-channel-hello`. The success `result` is `agent-channel-hello-ack`.
   - **Before a successful hello:** any other method, a second hello, or a malformed first frame gets an error reply when a `requestId` is readable, and the agent then closes the connection.
   - **Method names:** `local.<operationId>` for the `local-openapi.yaml` operations (not served yet) and `agent.<name>` for agent-internal methods.
   - **Contract package:** add examples, and update the bundled files, `counts.json`, the `manifest.json` hashes and the package validator, following how issue 1 of `docs/intake/2026-10-23-document-flow.md` locked its schemas. Regenerate the TypeScript types in `packages/agent-channel/src/generated` through its `generate` script.
   - **Fixtures:** add **golden frame fixtures** for both stacks under `docs/prd/contracts/examples/agent-channel/`, as hex of the full length-prefixed bytes plus the decoded JSON: a hello request, a hello-ack reply, an error reply, a notification, and one oversize-length header.
3. **Agent frame codec (C#)** mirrors `frame-codec.ts` exactly.
   - **Accept:** a uint32 LE length, then strict UTF-8 (invalid bytes rejected) JSON of at most 1 MiB.
   - **On a bad frame:** the length header is read first and an oversize frame is rejected before its body is read. Invalid JSON or a non-object closes the connection.
   - **Tests:** decode the golden fixtures, and encode to byte-identical fixtures.
4. **Agent pipe server.**
   - **Pipe name:** computed exactly like `buildPipeName`, from the current user's SID via `WindowsIdentity` on Windows. Behind a small `IUserIdentity` port, the tests and Linux use an injected SID.
   - **Creation:** `PipeOptions.CurrentUserOnly | Asynchronous`. On Windows the server also sets a `PipeSecurity` that grants only the current SID, and it refuses to run in Session 0.
   - **Singleton per user:** a named mutex `Local\mach-bim-agent-<same hash>`. A second instance exits with code 3 and a one-line message, without opening the pipe.
   - **Limits:** at most 32 in-flight requests per connection (more get error `BACKPRESSURE`), a 30 s default deadline per request, and a 60 s maximum. A broken connection never stops the server.
5. **Hello handling (agent side).**
   - **Validate** the payload against the hello schema rules: `channelVersion` 1, hex64 hashes and nonce, a uuid, a positive pid, unique capabilities. Hand-written checks are fine, covered by tests that use the schema examples.
   - **Build hash:** compute the agent build hash as the SHA-256 of the file at `Environment.ProcessPath`. `expectedAgentBuildHash` must equal it, otherwise reply error `AGENT_BUILD_HASH_MISMATCH` and close.
   - **Client PID check:** on Windows, compare `clientProcessId` with `GetNamedPipeClientProcessId`, and reply `PEER_MISMATCH` and close on a difference. On other platforms this check is skipped behind a port.
   - **Reply:** `agent-channel-hello-ack` with the echoed nonce, `agentBuildHash`, `capabilities` = the requested set ∩ supported (`["agent.ping"]` for now) and `acceptedAt` (UTC). There is no `signature` (DEC2-19/20).
   - **After hello:** `agent.ping` returns `{}`. An unknown method returns error `METHOD_NOT_FOUND` and keeps the connection open.
6. **Logging:** one structured line per connection event (accepted, hello ok or rejected with its code, closed with its reason). Logs never contain the nonce, payloads or anything from the client's frames beyond the method name and error codes.

## Out of scope (separate intakes)
- **Wiring desktop main to connect** (`agentState` in bootstrap, reconnect, peer verification of the agent process). Node cannot read the pipe server PID without a native helper, so the approach (a native addon, or main launching the agent) needs its own decision.
- The Revit add-in, the `local.*` operations, snapshots, device credential hand-off (#126), and an installer or service registration.

## Rules
- **Issue 1** touches `docs/prd/contracts` and `packages/agent-channel` only (contracts and generated types, plus a TS test that the client's frames match the golden fixtures). **The other issues** touch `agent/` only.
- **C# tests (xunit):** they run on Linux in the sandbox, using `NamedPipeServerStream`/`NamedPipeClientStream` (Unix domain sockets on Linux) with an injected identity. Windows-only checks (ACL, Session 0, client PID) sit behind ports with fakes in tests, and are marked as Windows-only facts.
- **No sleeps:** tests use deadlines, not `Thread.Sleep`.
- **Gate:** `dotnet test agent/NanoBIM.Agent.sln --nologo -v quiet` passes. `npm run typecheck` and `npm test` stay green.
- **Suggested order:**
  1. Contract lock: request/reply schemas and golden fixtures.
  2. Solution scaffold: `agent/NanoBIM.Agent.sln` with `src/NanoBIM.Agent`, `tests/NanoBIM.Agent.Tests`, `Directory.Build.props`, `Directory.Packages.props` and `.gitignore` for `bin/` and `obj/`.
  3. Frame codec.
  4. Pipe server, singleton and limits.
  5. Hello handling and `agent.ping`.
