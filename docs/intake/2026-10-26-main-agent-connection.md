# Intake brief: desktop main launches and connects to the local agent (PRD 22)

This brief scopes one intake. Issue bodies may cite it (it is committed on the feature branch) and must also cite the PRD and contracts named below.

## Goal
Desktop main starts the C# agent (`agent/NanoBIM.Agent`, f56), connects to its named pipe, completes the `channel.hello` handshake and reports `agentState` in `desktop.bootstrap`. That state is `STARTING`, `READY`, `OFFLINE` or `INCOMPATIBLE`; today it is hard-coded `OFFLINE` in `apps/desktop/src/main/dispatcher.ts`.

Main already has the client side in `packages/agent-channel`:
- `AgentChannelClient`, `encodeFrame`/`FrameDecoder`;
- `createHello`/`verifyHelloAck`;
- `computeImageBuildHash`, `buildPipeName`.

The wire contract is locked in `agent-channel-request.json`, `agent-channel-reply.json`, `agent-channel-hello.json` and `agent-channel-hello-ack.json`. Lock no new contract.

PRD: `22_Electron_desktop_va_IPC.md`:
- section "Main → agent và agent → add-in": main verifies the agent peer, nonce, build hash; credentials never in the pipe name or command line; same-SID malware is out of scope;
- section "Device enrollment" (later consumer: #126).

`06_Revit_MCP_va_thao_tac.md` § "Electron và runtime boundary v2.2".

## Decisions (taken for this intake; confirm or edit before running)
1. **Main launches the agent itself** (user choice, 2026-10-26). This is how main verifies the peer without native code.
   - **Before the spawn:** main hashes the agent executable with `computeImageBuildHash`. That hash is the hello `expectedAgentBuildHash`, and the agent independently compares it with its own `Environment.ProcessPath` hash.
   - **The spawn:** `child_process.spawn(agentPath, [], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false })`.
     - Main knows the child PID.
     - No secrets go on the command line or in the environment.
     - `env` is a minimal allowlist: `SystemRoot`, `TEMP`, `TMP`, `USERPROFILE`, `LOCALAPPDATA`.
   - **Squatting:** the agent creates its first pipe instance with `FirstPipeInstance`. If anything else already owns the name, the agent exits with code 3, and main reports `INCOMPATIBLE` with that reason and does **not** connect. Same-SID malware remains out of scope, as the PRD states.
   - **Platform:** Windows only. On other platforms main never spawns the agent, and the state stays `OFFLINE`.
2. **The agent announces its pipe on stdout (agent change, one issue in `agent/`).**
   - **Ready line:** once the first pipe instance exists, the agent writes exactly one line to **stdout**: `{"event":"listening","pipe":"<full pipe path>"}`, where the path is `PipeNames.PipePath(sid)`. Logs stay on stderr. Main reads this line from the child it spawned, so it never needs to look up the user SID itself.
   - **Main's checks on the line:**
     - the path must match `^\\\\\.\\pipe\\mach-bim-agent-[0-9a-f]{32}$`;
     - the line must arrive within 15 s;
     - it must be under 1 KiB, and it is the only stdout line main accepts; more output is ignored and logged by length only.
   - **Lifetime:** the agent treats **EOF on stdin** as "parent gone". It runs the same graceful shutdown as Ctrl+C, so it never outlives main when main crashes. Main closes the child's stdin on quit and waits up to 5 s before `kill()`.
3. **Agent path** (`desktop-config.ts`):
   - **Config field:** a new optional `agentExecutablePath`. It must be an absolute local-drive path (`^[A-Za-z]:\\`), with no UNC and no relative path.
   - **Default when absent:** `path.join(process.resourcesPath, "agent", "NanoBIM.Agent.exe")`.
   - **Missing file:** `OFFLINE` with reason `AGENT_NOT_INSTALLED`, and no retry loop.
   - **Packaging** the agent into the installer is out of scope (P7).
4. **Connect and hello.**
   - **Connect:** `net.connect(pipePath)`, then wrap the socket in `AgentChannelClient`.
   - **Hello request:** `method: "channel.hello"` with a `createHello` payload:
     - `clientInstanceId`: a new uuid per main process;
     - `clientBuildHash`: the SHA-256 of `process.execPath`, computed once and asynchronously;
     - `expectedAgentBuildHash`: from decision 1;
     - `clientProcessId`: `process.pid`;
     - `requestedCapabilities`: `["agent.ping"]`.
   - **On the reply:** pass `reply.result` to `verifyHelloAck`.
     - Ok → `READY`.
     - A nonce or build-hash mismatch, or an error reply (`AGENT_BUILD_HASH_MISMATCH`, `PEER_MISMATCH`, `HELLO_INVALID`) → `INCOMPATIBLE`, close the connection, stop the child, and **no automatic retry** until the app restarts.
   - **Hello deadline:** 10 s.
5. **Supervision and states.**
   - **`STARTING`:** from the spawn until hello succeeds.
   - **`OFFLINE`, then retry:**
     - the child exits with any other code, or crashes;
     - the pipe closes;
     - an `agent.ping` health check fails. It is sent every 30 s with a 5 s deadline.

     Main then restarts the child with back-off of 1 s, 2 s, 4 s and so on, capped at 60 s. The back-off resets after 5 minutes of `READY`.
   - **`INCOMPATIBLE`, no retry:** exit code 3 (name taken), 4 (Session 0) or 5 (build hash), and any hello verification failure.
   - **Bootstrap:** `desktop.bootstrap` returns the current state. Pushing state-change events to the renderer is out of scope; the renderer re-reads the bootstrap.
   - **Signing out:** does not stop the agent. The agent holds no user credential yet; that arrives with #126.
6. **Logging:** main logs one line per transition: `agent.state {from, to, reason}`. Reasons are codes or exit codes. Main never logs the nonce, hashes, the pipe path beyond its hash suffix, or any child stdout or stderr content (only byte counts).

## Out of scope
- Forwarding `local.*` operations.
- The Revit add-in.
- Device credential hand-off (#126).
- Renderer UI for agent state.
- Installer packaging.
- The hello-ack signature.

## Rules
- **Issue split:**
  - one issue in `agent/` (decision 2: ready line and stdin-EOF shutdown, with xunit tests on Linux);
  - the other issues in `apps/desktop/src/main` (plus `packages/agent-channel` only for a small, tested helper if needed).
- **Main tests (vitest)** use injected ports, with no real process or pipe:
  - a `spawn` port returning a fake child (stdin/stdout/stderr streams, `exit` events);
  - a `connect` port returning a fake duplex stream;
  - a clock and a file hasher.
- **Cases the main tests must cover:**
  - each state transition, and each exit code mapping;
  - ready-line validation (bad path, timeout, oversize);
  - hello verification failures, and that `INCOMPATIBLE` never retries;
  - the back-off schedule and its reset;
  - ping failure;
  - quit closes stdin and kills after 5 s;
  - logs never contain the nonce or hashes (sentinel);
  - a non-Windows platform never spawns.
- **Suggested order:**
  1. Agent: ready line and stdin-EOF shutdown.
  2. Main: agent path config.
  3. Main: `AgentSupervisor` (spawn, ready line, exit codes, back-off, quit).
  4. Main: connect, hello and ping health.
  5. Main: wire `agentState` into `desktop.bootstrap` and `index.ts` lifecycle.
