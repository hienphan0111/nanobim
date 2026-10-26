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

- At most 4 connections are **served** at once. A 5th client's connect may still complete (Linux socket backlog, Windows listener instance), but the server does not read its frames until a served connection closes, then promotes it. Only one connection is held; no new listener is created while it is held. The client's own hello deadline applies.
- Pipe ownership never lapses: at least one server handle for the name stays open from the first instance (`FirstPipeInstance` on Windows) until shutdown. A replacement listener is created before an accepted instance is served, and a finished instance is disposed last.
- If a replacement cannot be created, `pipe.instance_failed` is logged, open connections keep being served and creation is retried with 1 s, 2 s, 4 s ... (max 30 s) back-off. If no handle remains, the agent exits with code 3.
