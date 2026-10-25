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
