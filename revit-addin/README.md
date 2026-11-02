# NanoBIM Revit add-in (one lane per Revit year)

Thin Revit shell over a Revit-free core (`src/NanoBIM.RevitAddin.Core`). The shell cannot run without Revit,
so verify it manually as below.

## Layout

- `src/lanes/R<year>` — one lane project per supported Revit year (own package pin and target framework).
- `src/NanoBIM.RevitAddin.Shared` — `App.cs` and the `.addin` manifest shared by every lane.
- `src/NanoBIM.RevitAddin.Core` — Revit-free core (net48 + net8.0).
- `scripts/install-dev.ps1` — dev install/uninstall of one lane.

## Lanes

| Revit | Runtime | Package pin | Lane TFM |
|---|---|---|---|
| 2022 | .NET Framework 4.8 | `2022.1.80` | net48 |
| 2024 | .NET Framework 4.8 | `2024.3.60` | net48 |
| 2025 | .NET 8 | `2025.4.60` | net8.0-windows |
| 2026 | net10.0 | `2026.4.10` | net8.0-windows |
| 2027 | net10.0 | `2027.3.0` | net10.0-windows |

Install exactly **one lane per Revit year**. Revit 2023 and Revit 2028+ are unsupported (`UNSUPPORTED_VERSION`).
Revit API packages are compile-time only; no `RevitAPI*.dll` / `AdWindows.dll` is ever copied.

## Install (dev)

Close Revit for that year first; the script refuses while `C:\Program Files\Autodesk\Revit <Year>\Revit.exe` is running.

```powershell
./revit-addin/scripts/install-dev.ps1 -Year 2024              # builds Release, installs, prints the DLL sha256
./revit-addin/scripts/install-dev.ps1 -Year 2024 -Configuration Debug
./revit-addin/scripts/install-dev.ps1 -Year 2024 -Uninstall
```

Install builds the lane, copies the DLLs (plus polyfill DLLs on net48 lanes) to
`%APPDATA%\Autodesk\Revit\Addins\<Year>\NanoBIM\` and writes `Addins\<Year>\NanoBIM.RevitAddin.addin`.
Uninstall removes only the files the install copied and the `.addin`, then removes `NanoBIM\` if it is empty
(foreign files are kept and reported). Restart Revit afterwards.

## Log

`%LOCALAPPDATA%\MachBIM\logs\revit-addin.log` (size-capped, never contains the nonce).
If startup fails the add-in logs `startup.failed`, stays loaded but idle, and never throws into Revit.

## Verify READY

1. Use the lowercase `sha256:` line the install script printed, or recompute it for your year:

   ```powershell
   (Get-FileHash -Algorithm SHA256 "$env:APPDATA\Autodesk\Revit\Addins\<Year>\NanoBIM\NanoBIM.RevitAddin.dll").Hash.ToLower()
   ```

2. With the agent running and Revit `<Year>` open, call `local.localHandshake`, then `local.localContext`
   (the f68 path, #397–#399) with that hash as `expectedAdapterBuildHash`. The state should be `READY`.
3. Call `local.localContext` again with a different hash: the state must be `RESTART_REVIT_REQUIRED`.

Repeat per installed year (2022, 2024, 2026 and 2027 on the owner's machine).

## Out of scope

Installer/MSI, signed manifest, updater, ribbon UI, documents and ExternalEvent.
