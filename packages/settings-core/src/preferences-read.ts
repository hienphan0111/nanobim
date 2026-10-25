// Reads USER-scope appearance preferences from a settings.json payload. Browser-safe.
import { validate } from "@mach-bim/contracts/browser";
import {
  normalizePreferences,
  TOAST_KEY_PREFIX,
  type NormalizedPreferences,
  type UserPreferences,
} from "./preferences.js";

export const THEMES = ["system", "light", "dark"] as const;
export type Theme = (typeof THEMES)[number];

/** Display-only: any stored string outside THEMES renders as "system". */
export function resolveTheme(theme: string): Theme {
  return THEMES.find((t) => t === theme) ?? "system";
}

const UI_FIELDS = {
  "ui.density": "density",
  "ui.theme": "theme",
  "ui.language": "language",
  "ui.timezoneDisplay": "timezoneDisplay",
  "ui.panelRatio": "panelRatio",
} as const;

export function readPreferences(settings: unknown): NormalizedPreferences {
  const checked = validate("settings", settings);
  if (!checked.ok) throw new Error("Invalid settings.json payload");
  const s = settings as { values: { key: string; value: unknown }[] };

  // Wrong-typed values are passed through on purpose; normalizePreferences rejects them per field.
  const partial: Record<string, unknown> = {};
  const toast: Record<string, unknown> = {};
  for (const { key, value } of s.values) {
    if (key in UI_FIELDS) {
      const field = UI_FIELDS[key as keyof typeof UI_FIELDS];
      if (!(field in partial)) partial[field] = value;
    } else if (key.startsWith(TOAST_KEY_PREFIX)) {
      const type = key.slice(TOAST_KEY_PREFIX.length);
      if (!(type in toast)) toast[type] = value;
    }
  }
  if (Object.keys(toast).length > 0) partial.toast = toast;
  return normalizePreferences(partial as Partial<UserPreferences>);
}
