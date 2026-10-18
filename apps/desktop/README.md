# @mach-bim/desktop

Minimal Electron shell that wires the `packages/*` libraries so a P0 PoC can run.
Business UI, packaging, signing, the updater, fuses, sign-in wiring and the agent pipe are separate issues.
`src/main/credential-vault.ts` exports `createSafeStorageVault` (DPAPI via injected `safeStorage`); it is not yet wired into `index.ts`.

- `src/main` – single-instance lock, `app://mach-bim` protocol (serves only `dist/renderer`), one hardened `BrowserWindow`
  (`SECURE_WEB_PREFERENCES` + preload + `--renderer-session-id`), CSP from `buildCsp`, navigation/`window.open` policy,
  and the `desktop.bootstrap`-only bridge dispatcher. Every other method answers `CAPABILITY_NOT_ENABLED`.
- `src/preload` – exposes only `window.machBim` (bridge API + `events`); never raw `ipcRenderer`.
- `src/renderer` – React page: nav bar from `ROUTE_IDS` (changes only the URL hash).

Main is bundled with Vite (SSR build, `electron` and Node built-ins external) rather than emitted by `tsc`, because the
workspace packages ship TypeScript sources that Node cannot load directly. `tsc` is used for type checking.

## Run locally (Windows)

The repo's `.npmrc` sets `ELECTRON_SKIP_BINARY_DOWNLOAD=1`, so `npm install` does not fetch the Electron binary. Download it once:

```powershell
$env:ELECTRON_SKIP_BINARY_DOWNLOAD = ""
node node_modules\electron\install.js
npm run start -w @mach-bim/desktop
```

`start` builds renderer, preload and main, then runs `electron .`.

## What the page shows

App version, the current route (hash), the renderer session id issued by main, and the list of `enabledMethods`
returned by `desktop.bootstrap` for the signed-out policy. If the bridge call fails, an error message is shown instead.
Labels and errors use the Vietnamese message catalog; route ids and method names remain diagnostic values.

## Versions

`electron`, `vite`, `react`, `react-dom` and `@vitejs/plugin-react` are pinned to exact versions. DEC2-14 (exact pins) is
still open and may change them. React is on 18.x as specified by the issue.

## Scripts

`build`, `start`, `typecheck`, `test`. The test suite runs a real build and checks the preload and renderer bundles for `node:` specifiers.

## Packaging

`forge.config.ts` configures Electron Forge (DEC2-14): asar on, output in `out/`, only `dist/` and `package.json` in the app,
a per-user Squirrel.Windows maker, and fuses derived from `REQUIRED_FUSES` in `@mach-bim/desktop-policy`.

```powershell
npm run package -w @mach-bim/desktop   # build + package
npm run make -w @mach-bim/desktop      # build + Squirrel installer (Windows only)
```

Builds are unsigned unless both `MACH_BIM_SIGN_CERT_FILE` and `MACH_BIM_SIGN_CERT_PASSWORD` are set; setting only one
makes the config throw. Unsigned P0/PoC builds stay within the pilot group. The auto-update feed is a separate issue.
