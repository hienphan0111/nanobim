# NanoBIM Revit add-in (Revit 2025 lane)

Thin Revit shell (`src/NanoBIM.RevitAddin`) over a Revit-free core (`src/NanoBIM.RevitAddin.Core`).
The shell is only compiled in CI; it cannot run without Revit, so verify it manually as below.
Only the **Revit 2025 (.NET 8)** lane exists; 2026+ need their own build and package pins.

## Build

```powershell
dotnet build revit-addin/src/NanoBIM.RevitAddin -c Release
```

Revit API packages are compile-time only; no `RevitAPI*.dll` / `AdWindows.dll` is copied to the output.

## Install (manual)

Copy these from `revit-addin/src/NanoBIM.RevitAddin/bin/Release/net8.0-windows/` to
`%APPDATA%\Autodesk\Revit\Addins\2025\`:

- `NanoBIM.RevitAddin.dll`
- `NanoBIM.RevitAddin.Core.dll`
- `NanoBIM.RevitAddin.addin`

Alternatively, put the two DLLs in a subfolder (e.g. `NanoBIM\`) and change the `<Assembly>` value in the
`.addin` to `NanoBIM\NanoBIM.RevitAddin.dll`. Restart Revit.

## Log

`%LOCALAPPDATA%\MachBIM\logs\revit-addin.log` (size-capped, never contains the nonce).
If startup fails the add-in logs `startup.failed`, stays loaded but idle, and never throws into Revit.

## Verify READY

1. Compute the add-in's own hash (lowercase):

   ```powershell
   (Get-FileHash -Algorithm SHA256 "$env:APPDATA\Autodesk\Revit\Addins\2025\NanoBIM.RevitAddin.dll").Hash.ToLower()
   ```

   If you used a subfolder, hash `...\2025\NanoBIM\NanoBIM.RevitAddin.dll` instead.

2. With the agent running and Revit open, call `local.localHandshake`, then `local.localContext`
   (the f68 path, #397–#399) with that hash as `expectedAdapterBuildHash`. The state should be `READY`.
3. Call `local.localContext` again with a different hash: the state must be `RESTART_REVIT_REQUIRED`.

## Out of scope

Packaging, installer, signed manifest, updater, other Revit lanes, ribbon UI, documents and ExternalEvent.
