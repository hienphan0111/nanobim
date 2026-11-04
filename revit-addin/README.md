# NanoBIM Revit add-in (one lane per Revit year)

Thin Revit shell over a Revit-free core (`src/NanoBIM.RevitAddin.Core`). The shell cannot run without Revit,
so verify it manually as below.

## Layout

- `src/lanes/R<year>` — one lane project per supported Revit year (own package pin and target framework).
- `src/NanoBIM.RevitAddin.Shared` — `App.cs`, `DocumentEvents.cs` and the `.addin` manifest shared by every lane.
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

1. Run `install-dev.ps1` for the year and copy the 64-hex hash after `sha256:` that it printed (without the
   `sha256:` prefix), or recompute it:

   ```powershell
   (Get-FileHash -Algorithm SHA256 "$env:APPDATA\Autodesk\Revit\Addins\<Year>\NanoBIM\NanoBIM.RevitAddin.dll").Hash.ToLower()
   ```

2. Open the desktop app and sign in.
3. Select a project (Quản lý dự án) and open the Project page.
4. With Revit `<Year>` open, paste the hash into "Hash add-in mong đợi (dev)". The panel should show
   `READY` ("Revit đã kết nối (PID …)").
5. Enter any other valid 64-hex hash: the panel shows `RESTART_REVIT_REQUIRED`
   ("Add-in đang chạy khác bản mong đợi. …"). Click
   "Dùng hash add-in đang kết nối (dev)" to restore the connected hash.
6. Repeat for each installed year (2022, 2024, 2026 and 2027 on the owner's machine).

The dev hash field is a shortcut until the signed release manifest (P7).

## See open documents on the Models page

1. Install a lane (above) and open a **saved** RVT in a supported Revit year.
2. Sign in to the desktop app and open a project's Models page.
3. The document appears under "Đang mở trong Revit". The active document is marked, and the list follows
   documents being opened, closed, switched and changed.
4. An unsaved document is listed with "Lưu file trước khi gắn" — save it before binding.

`local.localContext` returns one context per open document that matches a project binding pushed by desktop main
(`agent.setProjectBindings`). Unsaved (SESSION_ONLY) documents never match. The end-to-end test is `AgentEndToEndTests`.

Document keys and titles are never written to the add-in or agent logs. Family and linked documents are not listed.

## Out of scope

Installer/MSI, signed manifest, updater, ribbon UI, binding an open document to a model, and ExternalEvent.
