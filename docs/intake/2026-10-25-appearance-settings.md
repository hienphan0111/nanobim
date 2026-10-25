# Intake brief: desktop Appearance settings (R2-SETTINGS-01, R2-SETTINGS-03)

This brief scopes one intake. Issue bodies may cite it (it is committed on the feature branch) and must also cite the PRD and contracts named below.

## Goal
A signed-in user picks density, theme and display timezone in the desktop **app-settings** route. The choice is saved to their USER settings scope, and it is applied app-wide from the next sign-in onward.

**Already done:**
- **Backend:** `getSettings`/`saveSettings` validate the USER keys (`apps/backend/src/nanobim_backend/domain/settings.py` `_USER_KEYS`: `ui.density`, `ui.theme`, `ui.language`, `ui.timezoneDisplay`, `ui.panelRatio`, plus `notify.toast.*`).
- **`@mach-bim/settings-core`:** has `preferences.ts` (`normalizePreferences`, `toSettingsUpdate`, `DEFAULT_PREFERENCES`) and `preference-draft.ts` (`createPreferenceDraft`). Nothing in `apps/desktop` uses them yet.

**Missing:**
- The renderer has no preferences load, no Appearance section, and no theme or density styling (`apps/desktop/src/renderer/style.css` is five plain rules).
- The USER scope id comes from `desktop.bootstrap` `settingsScopeIds.user` (BE-GAP-01).

Lock no new contract.

PRD:
- `14_Security_settings_van_hanh.md`: the Appearance row of "Bảy trang cài đặt": density/theme, language (vi default, en optional, strings only from the catalog), timezone display, panel ratio; User/device. Also drafts.
- `19_Requirements.md`: R2-SETTINGS-01; R2-SETTINGS-03 (Asia/Ho_Chi_Minh default; density; local dirty draft; due dates use the **project** timezone).
- `01_UI_baseline_va_pham_vi.md`: app-settings.

## Decisions (taken for this intake; confirm or edit before running)
1. **Preferences are loaded once per sign-in, app-wide.**
   - **Load:** when `authState` becomes `SIGNED_IN` and `settingsScopeIds.user` exists, the renderer calls `shared.getSettings({scopeId: user})` once and parses it with `normalizePreferences`. Unknown or invalid values fall back to `DEFAULT_PREFERENCES`; they are logged nowhere and never fail the app.
   - **Sharing:** the result lives in one small store (the shape of `current-project.ts`) that pages read. Signed out, or before the load, the defaults apply.
   - **Cache:** none in `localStorage`. A brief default-styled first paint after sign-in is acceptable.
2. **What is applied:**
   - **Density:** `document.documentElement.dataset.density = "comfortable" | "compact"`.
   - **Theme:** `dataset.theme = "light" | "dark"`, or no attribute for `system`. The theme keys are `system`, `light` and `dark`; any other stored string is treated as `system`.
   - **Styling:** `style.css` gains CSS custom properties for background, text, link, nav background, border and spacing, plus a `@media (prefers-color-scheme: dark)` block guarded by `:root:not([data-theme="light"])` and a `[data-theme="dark"]` block. Compact density reduces the spacing tokens. Existing rules switch to the tokens. The pages' markup does not change.
   - **Timezone display:** used for times that have no project, such as notification `createdAt` in `InboxPanel.tsx` and the license timestamps.
     - Project-scoped times keep the **project** timezone (history, issue list, issue detail), as R2-SETTINGS-03 requires. Do not change them.
     - `license-status.tsx` currently shows the OS zone. It switches to the preference.
3. **Appearance section in `app-settings`.** It is rendered under the Provider section, only when signed in with a USER scope id.
   - **Fields:**

     | Field | Input |
     | --- | --- |
     | `ui.density` | radio: Thoải mái / Gọn |
     | `ui.theme` | select: Theo hệ thống / Sáng / Tối |
     | `ui.timezoneDisplay` | select from `Intl.supportedValuesOf("timeZone")`, default `Asia/Ho_Chi_Minh` |
     | `ui.language` | select with only `vi` (Tiếng Việt) enabled. English is listed **disabled** with the reason "Chưa có bản tiếng Anh", since only the vi catalog exists |

   - **Not shown:** `ui.panelRatio` (no split panel exists yet) and `notify.toast.*` (no toast UI exists yet). Their stored values are preserved on save: the save body is built from the full normalized preferences with `toSettingsUpdate`, so they round-trip unchanged.
   - **Draft:** `createPreferenceDraft`, with Save and Revert enabled only when dirty.
   - **Preview:** changing density or theme previews it live, by applying it to `documentElement` while the draft is dirty. Revert, unmount and a failed save restore the saved values. A successful save updates the app-wide store.
   - **Save:** `shared.saveSettings` with `If-Match` from the `getSettings` frame ETag. The window-close dirty guard uses `markDirty`/`markClean` (`dirty-state.ts`), as in the Provider section.
4. **Errors** (Vietnamese text in a new `appearance-settings-messages.ts`):
   - **409:** reload, then "Cài đặt đã thay đổi, đã tải lại".
   - **422 `VALIDATION_FAILED`:** map `/values/<i>/value` to the field of that key, and anything else to a form error.
   - **404/403 on the scope:** a form error, with no retry loop.
   - **Offline:** blocked through the existing `useActionGate` pattern that the Provider section uses.
5. **Accessibility:** labelled inputs, a `fieldset`/`legend` for the density radios, errors linked through `aria-describedby` with `aria-invalid`, and status messages in a `role="status"` region. Follow `provider-settings.tsx`.

## Rules
- Desktop only (`apps/desktop`, plus `packages/settings-core` only if a helper needs a small, tested extension, for example the theme enum). No backend, contract or PRD edits.
- Tests (vitest) cover:
  - one load per sign-in and none when signed out;
  - fallback to defaults on a bad value;
  - the `documentElement` attributes for each density and theme;
  - preview and revert;
  - the round trip of untouched `ui.panelRatio` and `notify.toast.*`;
  - each error mapping;
  - inbox and license times using the preference, while project pages keep the project timezone.
- **Suggested order:**
  1. The app-wide preferences store and its load, plus the apply function and CSS tokens.
  2. The Appearance controller (draft, save, errors).
  3. The Appearance section UI.
  4. Timezone display wiring for the inbox and license status.
