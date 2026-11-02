# Intake brief: Revit add-in lanes 2022, 2024, 2026 and 2027 next to 2025 (P1)

This brief scopes one intake. Issue bodies may cite it (it is committed on the feature branch) and must also cite the PRD and contracts named below.

## Goal
f69 (`revit-addin/`) builds only the Revit 2025 lane. The user's machine has Revit **2022, 2024, 2026 and 2027**, and no 2025. This feature adds one build lane per installed version, keeps 2025, and widens the agent's support matrix, so the add-in can be verified on that machine.

Runtimes measured on the user's machine (2026-11-02), and the `Nice3point.Revit.Api.RevitAPI` package TFMs:

| Revit | Runtime | Package pin | Package TFM |
|---|---|---|---|
| 2022 | .NET Framework 4.8 (no runtimeconfig) | `2022.1.80` | net48 reference assemblies |
| 2024 | .NET Framework 4.8 | `2024.3.60` | `.NETFramework4.8` |
| 2025 | .NET 8 (existing) | `2025.4.60` | `net8.0-windows` |
| 2026 | `net10.0` (from `Revit.runtimeconfig.json`) | `2026.4.10` | `net8.0-windows7.0` |
| 2027 | `net10.0` | `2027.3.0` | `net10.0-windows7.0` |

PRD:
- `06_Revit_MCP_va_thao_tac.md` "Electron và runtime boundary v2.2": "add-in build theo exact Revit lane" (the add-in is built per exact Revit lane);
- `03_Kien_truc_va_ADR.md` ADR2-01 ("add-in theo Revit lane …, không ép cùng runtime": the add-in follows its Revit lane and is not forced onto a shared runtime);
- `19_Requirements.md` line 10: a build outside the matrix gets `UNSUPPORTED`.

Contracts: `addin-channel-hello.json` is unchanged; `revitMajor ≥ 2020` already admits every lane.

## Pre-step (done by the operator on the feature branch before the factory runs, not an issue)
The user approved this on 2026-11-02:
- `.sandcastle/Dockerfile` installs `dotnet-sdk-10.0` next to `dotnet-sdk-8.0`, from the same Microsoft apt repo;
- the operator rebuilds the image with `npm run factory:image`.

Issues may then assume that `dotnet --list-sdks` shows both 8.0 and 10.0 in the sandbox. Do not add a `global.json`. The agent stays `net8.0`.

## Decisions (taken for this intake; confirm or edit before running)
1. **One shell project per lane.**
   - **Layout:** `revit-addin/src/lanes/R<year>/NanoBIM.RevitAddin.R<year>.csproj` for 2022, 2024, 2025, 2026 and 2027. The existing `src/NanoBIM.RevitAddin` project becomes the 2025 lane under `lanes/R2025`.
   - **Shared sources:** `App.cs` and `NanoBIM.RevitAddin.addin` move to a plain shared folder, `revit-addin/src/NanoBIM.RevitAddin.Shared/`, which is not a project. Every lane links them with `<Compile Include=… Link=…>` and `<None Include=… Link=… CopyToOutputDirectory=…>`.
   - **Same output everywhere:** every lane keeps `AssemblyName` `NanoBIM.RevitAddin`, `RootNamespace` `NanoBIM.RevitAddin` and the same `AddInId`. A user installs exactly one lane per Revit year.
   - **TFM per lane:** R2022 and R2024 use `net48`. R2025 and R2026 use `net8.0-windows`; this runs on Revit 2026's .NET 10 runtime because .NET is forward-compatible, and it matches the 2026 package TFM. R2027 uses `net10.0-windows`. All lanes set `EnableWindowsTargeting=true`.
   - **Package pins:** each lane pins its version with `VersionOverride` on the two `Nice3point.Revit.Api.*` references, per the table above. Keep `PrivateAssets=all` and `ExcludeAssets=runtime`, so no Revit DLL is ever copied.
   - **Solution:** all five lane projects are in `agent/NanoBIM.Agent.sln`, under the solution folder `revit-addin`, so the existing gate `dotnet test agent/NanoBIM.Agent.sln` builds every lane.
   - **Remove the shortcut comment:** delete the old `shortcut: only the Revit 2025 lane` comment in `Directory.Packages.props`.
2. **Core multi-targets `net48;net8.0`.** `net10.0` lanes consume the `net8.0` asset.
   - **Packages for net48 only:** the net48 build adds the polyfill packages it needs, with pinned versions: `System.Text.Json`, `System.Memory`, `Microsoft.Bcl.TimeProvider`, and `Microsoft.Bcl.AsyncInterfaces` if required.
   - **Small `#if NET` guards or private helpers for APIs net48 lacks:** `Convert.ToHexString`, `ArgumentNullException.ThrowIfNull`, `Random.Shared`, `RandomNumberGenerator.GetBytes(int)`, `SHA256.HashData`, `[GeneratedRegex]`, the range operator on strings, and `IsExternalInit` for records/`init`.
   - **Linked agent sources** (`FrameCodec.cs`, `PipeNames.cs`): when they need guards, add the `#if NET` guards in the agent source itself. The agent's `net8.0` code path must stay byte-for-byte equivalent in behaviour, and the agent tests must stay green. Do not fork the files.
   - **No net48 test run:** the sandbox cannot run net48. `NanoBIM.RevitAddin.Core.Tests` stays `net8.0`. The net48 Core and the R2022/R2024 shells are compile-only in CI. Add one test asserting that the Core project file lists both target frameworks.
3. **Lane-neutral shell code.** `App.cs` uses only APIs present in Revit 2022 through 2027: `IExternalApplication`, `UIControlledApplication.ControlledApplication.VersionNumber`/`VersionBuild`, and `OnShutdown`.
   - `Environment.ProcessId` does not exist on net48; use `Process.GetCurrentProcess().Id` there, behind `#if NET`.
   - Behaviour is identical across lanes: log and stay idle on startup failure, never throw into Revit, cancel within 2 s on shutdown.
4. **Agent support matrix.** In `LocalContextMethods`, replace `revitMajor != 2025 → UNSUPPORTED` with a single named constant set `{2022, 2024, 2025, 2026, 2027}`. A major outside the set gives `UNSUPPORTED`, for example 2023 or 2028. The state precedence from f69 is unchanged. Update the existing tests: one test per supported year gives `READY`, and 2023 and 2028 give `UNSUPPORTED`.
5. **Dev install script.** `revit-addin/scripts/install-dev.ps1 -Year <2022|2024|2025|2026|2027> [-Configuration Release]`:
   - **Steps:** it builds that lane, then copies `NanoBIM.RevitAddin.dll`, `NanoBIM.RevitAddin.Core.dll` and the net48 polyfill DLLs from the lane output to `%APPDATA%\Autodesk\Revit\Addins\<Year>\NanoBIM\`. It writes the `.addin` to `Addins\<Year>\` with `<Assembly>NanoBIM\NanoBIM.RevitAddin.dll</Assembly>`, then prints the SHA-256 of the installed shell DLL for the README's READY check.
   - **Refusals:** it refuses to run while a `Revit.exe` of that year is running (check by path `C:\Program Files\Autodesk\Revit <Year>\Revit.exe`), refuses unknown years, and never deletes files outside `Addins\<Year>\NanoBIM\` and that one `.addin`.
   - **`-Uninstall`:** removes exactly those files.
   - **Not run in the sandbox:** the sandbox has no PowerShell, so the script is not executed there. Add a test that parses the script text for the year allowlist and the target path, so the year set stays equal to the agent matrix.
6. **README.** Rewrite `revit-addin/README.md` for all lanes: the lane table above, `install-dev.ps1` usage, and the per-year READY check. Keep the f69 log and verification sections.
7. **Out of scope:**
   - Revit 2023 and 2028+ (they stay outside the matrix);
   - the installer and MSI;
   - the signed manifest;
   - document reading, `contexts`, snapshot, and the ExternalEvent queue;
   - running net48 tests;
   - CI on a Windows runner.

## Suggested issues
1. **Core multi-target `net48;net8.0`:** polyfills, `#if NET` guards (including in the linked agent sources), and a test of the project's target frameworks. The agent and the net8.0 Core tests stay green.
2. **Lane projects:** the shared folder, R2022, R2024, R2025 (moved), R2026 and R2027, `VersionOverride` pins, solution entries, and a lane-neutral `App.cs`. Update `ShellTests`:
   - every lane project exists;
   - every lane pins the version from the table;
   - only lane projects reference `Nice3point`;
   - every lane links the shared `App.cs` and `.addin`.

   Depends on 1.
3. **Agent matrix** `{2022, 2024, 2025, 2026, 2027}` with tests. Independent.
4. **`install-dev.ps1`, README, and a test that the year allowlist equals the agent matrix.** Depends on 2 and 3.
