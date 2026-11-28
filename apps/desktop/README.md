# @mach-bim/desktop

Electron desktop app: a hardened main process, a preload that exposes only `window.machBim`, and a React renderer.

## What main does

- Single-instance lock, the `app://mach-bim` protocol (serves only `dist/renderer`), one hardened `BrowserWindow`
  (`SECURE_WEB_PREFERENCES` + preload + `--renderer-session-id`), CSP from `buildCsp`, navigation/`window.open` policy.
- **Bridge dispatcher** with auth: `desktop.bootstrap`, `auth.signIn` and `auth.signOut` (Keycloak PKCE flow, tokens kept in the
  DPAPI-backed credential vault). Methods outside the enabled set answer `CAPABILITY_NOT_ENABLED`.
- **Forwarded `shared.*` methods** go to the backend at `apiBaseUrl` once signed in.
- **SSE relay**: `shared.getEvents` subscriptions are relayed from the backend event stream to the renderer; `events` in the preload cancels them.
- `assets.pick`, `assets.export` (save dialog + download) and `links.openExternal` (only hosts in `MACH_BIM_EXTERNAL_HOSTS`).
- **Close lifecycle**: the window close is coordinated with the renderer's dirty state before the app quits.
- **Updater**: packaged builds only, and disabled (no network call) unless `updateManifestUrl`, `trustedFeedHosts` and `releaseKeys` are all configured.

Main is bundled with Vite (SSR build, `electron` and Node built-ins external) rather than emitted by `tsc`, because the
workspace packages ship TypeScript sources that Node cannot load directly. `tsc` is used for type checking.

## What the renderer shows

- **Signed out / loading / bootstrap error**: a centred brand card with the sign-in button and the localized error.
- **Signed in**: the Mạch shell from `docs/prd/reference/baseline-ui.html`: sidebar with the three route groups
  (`src/renderer/ui/route-meta.ts`), topbar with the current project breadcrumb and the notification bell, the page
  outlet in `main.main`, and a status footer with the app version.

### Styling

`src/renderer/style.css` holds the design tokens (light, dark, compact) followed by the baseline's shared layer
(shell, `.button`, `.panel`, `.metric-card`, `.data-table`, `.badge`, `.field`, `.note`, `.empty-state`) with the same
class names as the baseline file. `src/renderer/ui/components.tsx` wraps the common ones (`PageHeading`, `Panel`,
`MetricCard`, `Badge`, `EmptyState`, `Notice`) and `ui/icons.tsx` the baseline icons. Colours are tokens only
(a test rejects hex colours outside custom properties). Pages not yet rebuilt on these components get an interim
look from element rules under `.main`.

Labels and errors use the Vietnamese message catalog; server error text is never shown.

## Run the real app

The repo's `.npmrc` sets `ELECTRON_SKIP_BINARY_DOWNLOAD=1`, so `npm install` does not fetch the Electron binary. Download it once:

```powershell
$env:ELECTRON_SKIP_BINARY_DOWNLOAD = ""
node node_modules\electron\install.js
npm run start -w @mach-bim/desktop
```

`start` builds renderer, preload and main, then runs `electron .`. Without a sign-in config the app starts signed out and sign-in is disabled.

## Sign in for real

Sign-in needs an `https` Keycloak (DEC2-04) and the backend API. Provide `desktop-config.json` in the Electron user-data directory,
or point `MACH_BIM_DESKTOP_CONFIG` at a file elsewhere:

| Field | Meaning |
| --- | --- |
| `issuer` | IdP issuer URL (`https` only) |
| `authorizationEndpoint` | IdP authorization endpoint (`https` only) |
| `tokenEndpoint` | IdP token endpoint (`https` only) |
| `clientId` | public OAuth client id |
| `scopes` | non-empty array of scopes |
| `apiBaseUrl` | backend base URL (no credentials, query or fragment) |
| `updateManifestUrl`, `trustedFeedHosts`, `releaseKeys`, `dbSchema` | optional update settings; the updater stays disabled unless the first three are valid |

- All IdP URLs must be `https`. `apiBaseUrl` must be `https` too, except that `http://127.0.0.1` (not `localhost`) is accepted
  **only when the app is unpackaged**.
- A missing or invalid config logs one redacted line and leaves sign-in disabled.
- `MACH_BIM_EXTERNAL_HOSTS` is a comma-separated allow-list of hosts that `links.openExternal` may open.

## Mock mode (development only)

To look at and click through the UI without Keycloak or the backend, run the real renderer in a browser against a fake `window.machBim`:

```powershell
npm run dev:mock -w @mach-bim/desktop
```

The page signs in through the mock and shows the project catalog (120 synthetic projects, some archived), the issue list
(0-80 issues per project) and the inbox (30 notifications), with a 250 ms latency so loading states are visible.
Data is synthetic and deterministic.

| Query flag | Effect |
| --- | --- |
| `?mockError=403` / `422` / `500` | every list call (projects, issues, notifications, audit, families, documents, devices) fails with that status and an error body until the flag is removed; after a 422 the catalog and issue list show "Tải lại" |
| `?mockErrorMethod=listProjects` / `listIssues` / `getNotifications` / `getIssue` / `readAudit` / `listFamilies` / `listDocuments` / `listDevices` | limits `mockError` to that one method |
| `?mockError=409&mockErrorMethod=assets.export` | the source download fails with `409 EXPORT_IN_PROGRESS`; `assets.export` fails only when named, and 409 applies to no other method |
| `?mockSignedOut=1` | start signed out |

Mock mode lives in `dev/` with its own `vite.mock.config.ts`. It is type-checked and tested, but **never shipped**: it is not part
of `build`, `package` or `make`, nothing in `src/` imports it, and a test asserts the production renderer bundle contains no mock code.
Electron main is not mocked.

## Versions

`electron`, `vite`, `react`, `react-dom` and `@vitejs/plugin-react` are pinned to exact versions (DEC2-14, closed). React is on 18.x.

## Scripts

`build`, `start`, `dev:mock`, `typecheck`, `test`. The test suite runs a real build and checks the preload and renderer bundles for `node:` specifiers and mock code.

## Packaging

`forge.config.ts` configures Electron Forge (DEC2-14): asar on, output in `out/`, only `dist/` and `package.json` in the app,
a per-user Squirrel.Windows maker, and fuses derived from `REQUIRED_FUSES` in `@mach-bim/desktop-policy`.

```powershell
npm run package -w @mach-bim/desktop   # build + package
npm run make -w @mach-bim/desktop      # build + Squirrel installer (Windows only)
```

Builds are unsigned unless both `MACH_BIM_SIGN_CERT_FILE` and `MACH_BIM_SIGN_CERT_PASSWORD` are set; setting only one
makes the config throw. Unsigned P0/PoC builds stay within the pilot group. The auto-update feed is a separate issue.
