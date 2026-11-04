# NanoBIM Agent

Local agent that serves the per-user named pipe.

## Build and test

From the repo root:

    dotnet test agent/NanoBIM.Agent.sln

Warnings are errors (nullable enabled, `AnalysisLevel` latest). Package versions are pinned centrally in `Directory.Packages.props`.

## Target framework

net8.0 (user decision, see `docs/intake/2026-10-25-agent-channel.md`). Moving to .NET 10 later is a `TargetFramework` change in `Directory.Build.props`.

## Rule: never reference Revit

The agent never references `RevitAPI*` or `Autodesk.*` assemblies or packages. An architecture test enforces this.

## Pipe server semantics

`PipeServer` listens on `\\.\pipe\mach-bim-agent-<hash>` (current user only; refuses Session 0 with exit code 4; exit code 3 when the name is already taken).

Desktop pipe methods: `agent.ping`, `agent.setDeviceCredential`, `agent.clearDeviceCredential`, `agent.setProjectBindings`, `local.localHandshake`, `local.localContext`, `local.listOpenDocuments`.

`agent.setProjectBindings` replaces a project's model bindings atomically (`{projectId, bindings[]}`, at most 1000 bindings; an empty list clears the project). The store keeps at most 64 projects and evicts the least recently written. Invalid payloads get `INVALID_REQUEST` and change nothing. It is not served on the add-in pipe.

### Add-in pipe

A second `PipeServer` listens on `\\.\pipe\mach-bim-addin-<hash>` (same current-user-only DACL and peer checks) for Revit add-ins. It only serves `agent.ping`; desktop methods (`local.*`, `agent.setDeviceCredential`, ...) return `METHOD_NOT_FOUND`. The first frame must be an `addin-channel-hello`; an `agent-channel-hello` there (or an add-in hello on the desktop pipe) gets `HELLO_INVALID`. At most 8 connections are served at once (and 8 registered sessions); a duplicate `sessionId` is rejected. A session is removed from the registry when its connection closes (including hello timeout). Both servers share one cancellation; if either fails (e.g. the add-in name is taken) the whole run ends with the same exit code 3. The desktop server starts only after the add-in pipe exists, and the ready line is signalled by the desktop pipe only, so a taken add-in name also leaves stdout empty.

- At most 4 connections are **served** at once. A 5th client's connect may still complete (Linux socket backlog, Windows listener instance), but the server does not read its frames until a served connection closes, then promotes it. Only one connection is held; no new listener is created while it is held. The client's own hello deadline applies.
- Pipe ownership never lapses: the server keeps a pool of at most 5 instances (4 served, 1 listening or held), created lazily; the first one (`FirstPipeInstance` on Windows) is created at startup and, if that fails, the agent exits with code 3. A finished connection's instance is `Disconnect()`ed and reused as the listener; healthy instances go to an idle pool and are reused before any new one is created; they are disposed only at shutdown. A broken instance (`Disconnect()` threw) is disposed only once another instance is open, never the last open handle.
- If the pool cannot grow, `pipe.instance_failed` is logged, existing instances keep serving and growth is retried with 1 s, 2 s, 4 s ... (max 30 s) back-off; this never ends the run. If `Disconnect()` throws, the instance is kept (`pipe.instance_reset_failed`) while growth is retried, then retired once a new instance exists.
