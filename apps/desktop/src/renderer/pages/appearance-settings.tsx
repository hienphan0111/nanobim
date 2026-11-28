import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Notice, Panel } from "../ui/components.js";
import "./app-settings.css";
import { useActionGate, type OfflineDecision } from "../network-status.js";
import type { PreferencesStore } from "../preferences-store.js";
import {
  AppearanceSettingsController,
  type AppearanceField,
  type AppearanceSettingsApi,
} from "./appearance-settings-controller.js";
import { appearanceFieldErrorMessages, appearanceSettingsMessages as t } from "./appearance-settings-messages.js";

const THEMES = [
  ["system", t.themeSystem],
  ["light", t.themeLight],
  ["dark", t.themeDark],
] as const;
const DENSITIES = [
  ["COMFORTABLE", t.densityComfortable],
  ["COMPACT", t.densityCompact],
] as const;

/** USER-scope Appearance form; the caller decides whether to render it (signed in + user scope id). */
export function AppearanceSettingsSection(props: {
  api: AppearanceSettingsApi;
  scopeId: string;
  preferences: PreferencesStore;
  offlineDecision?: OfflineDecision;
}) {
  const { api, scopeId, preferences, offlineDecision } = props;
  const { blocked, canSubmit } = useActionGate(offlineDecision, "ISSUE_MUTATION");
  const [controller, setController] = useState<AppearanceSettingsController | null>(null);
  useEffect(() => {
    const c = new AppearanceSettingsController(api, scopeId, { store: preferences });
    setController(c);
    void c.load();
    return () => c.dispose();
  }, [api, scopeId, preferences]);
  if (controller === null) return <p>{t.loading}</p>;
  return <AppearanceContent controller={controller} blocked={blocked} canSubmit={canSubmit} />;
}

function timezones(): string[] {
  try {
    return Intl.supportedValuesOf("timeZone");
  } catch {
    return [];
  }
}

function formError(code: string, ready: boolean): string {
  if (code === "ETAG_MISSING") return t.etagMissing;
  return code === "VALIDATION_FAILED" || ready ? t.saveFailed : t.loadFailed;
}

function AppearanceContent({
  controller,
  blocked,
  canSubmit,
}: {
  controller: AppearanceSettingsController;
  blocked: boolean;
  canSubmit: () => boolean;
}) {
  const s = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const [offlineHit, setOfflineHit] = useState(false);
  const { draft, fieldErrors } = s;
  const ready = s.status === "ready";
  const zones = useMemo(() => {
    const list = timezones();
    return list.includes(draft.timezoneDisplay) ? list : [draft.timezoneDisplay, ...list];
  }, [draft.timezoneDisplay]);
  const errorId = (f: AppearanceField) => `appearance-${f}-error`;
  const fieldError = (f: AppearanceField) => {
    const code = fieldErrors[f];
    return code === undefined ? null : (
      <p id={errorId(f)} role="alert">
        {appearanceFieldErrorMessages[code] ?? appearanceFieldErrorMessages.invalid}
      </p>
    );
  };
  const describe = (f: AppearanceField, extra?: string) => {
    const ids = [fieldErrors[f] !== undefined ? errorId(f) : undefined, extra].filter(Boolean).join(" ");
    return {
      "aria-invalid": fieldErrors[f] !== undefined ? (true as const) : undefined,
      "aria-describedby": ids || undefined,
    };
  };
  const showOffline = blocked || offlineHit;
  const messageText = s.message === null ? null : t[s.message];
  return (
    <Panel title={t.title} titleId="appearance-settings-title">
      {s.status === "loading" && <p>{t.loading}</p>}
      {s.error !== null && <Notice tone="red">{formError(s.error, ready)}</Notice>}
      {messageText !== null && <Notice>{messageText}</Notice>}
      {showOffline && (
        <p id="appearance-save-offline" className="note amber">
          {t.offline}
        </p>
      )}
      {s.status === "error" && (
        <button type="button" className="button" onClick={() => void controller.load()}>
          {t.reload}
        </button>
      )}
      {ready && (
        <form
          aria-labelledby="appearance-settings-title"
          onSubmit={(e) => {
            e.preventDefault();
            if (!canSubmit()) {
              setOfflineHit(true);
              return;
            }
            setOfflineHit(false);
            void controller.save();
          }}
        >
          <fieldset className="appearance-choices" disabled={s.saving}>
            <legend>{t.density}</legend>
            {DENSITIES.map(([value, text]) => (
              <label key={value} className="check-label">
                <input
                  type="radio"
                  name="appearance-density"
                  value={value}
                  checked={draft.density === value}
                  onChange={() => controller.edit({ density: value })}
                  {...describe("density")}
                />
                {text}
              </label>
            ))}
            {fieldError("density")}
          </fieldset>
          <fieldset className="appearance-choices" disabled={s.saving}>
            <legend>{t.theme}</legend>
            {THEMES.map(([value, text]) => (
              <label key={value} className="check-label">
                <input
                  type="radio"
                  name="appearance-theme"
                  value={value}
                  checked={draft.theme === value}
                  onChange={() => controller.edit({ theme: value })}
                  {...describe("theme")}
                />
                {text}
              </label>
            ))}
            {fieldError("theme")}
          </fieldset>
          <div className="form-grid">
            <div className="field">
              <label htmlFor="appearance-timezoneDisplay">{t.timezoneDisplay}</label>
              <select
                id="appearance-timezoneDisplay"
                value={draft.timezoneDisplay}
                disabled={s.saving}
                onChange={(e) => controller.edit({ timezoneDisplay: e.target.value })}
                {...describe("timezoneDisplay")}
              >
                {zones.map((z) => (
                  <option key={z} value={z}>
                    {z}
                  </option>
                ))}
              </select>
              {fieldError("timezoneDisplay")}
            </div>
            <div className="field">
              <label htmlFor="appearance-language">{t.language}</label>
              <select
                id="appearance-language"
                value={draft.language}
                disabled={s.saving}
                onChange={(e) => controller.edit({ language: e.target.value as "vi" | "en" })}
                {...describe("language")}
              >
                <option value="vi">{t.languageVi}</option>
                <option value="en" disabled aria-describedby="appearance-language-en-reason">
                  {t.languageEn}
                </option>
              </select>
              <small id="appearance-language-en-reason">{t.languageEnUnavailable}</small>
              {fieldError("language")}
            </div>
          </div>
          <div className="button-row">
            <button
              type="submit"
              className="button primary"
              disabled={!s.canSave || s.saving || blocked}
              aria-describedby={showOffline ? "appearance-save-offline" : undefined}
            >
              {s.saving ? t.saving : t.save}
            </button>
            <button type="button" className="button ghost" disabled={!s.canRevert} onClick={() => controller.revert()}>
              {t.revert}
            </button>
          </div>
        </form>
      )}
    </Panel>
  );
}
