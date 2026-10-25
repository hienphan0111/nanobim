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

const UI_FIELDS = new Map<string, keyof UserPreferences>([
  ["ui.density", "density"],
  ["ui.theme", "theme"],
  ["ui.language", "language"],
  ["ui.timezoneDisplay", "timezoneDisplay"],
  ["ui.panelRatio", "panelRatio"],
]);

export function readPreferences(settings: unknown): NormalizedPreferences {
  const checked = validate("settings", settings);
  if (!checked.ok) throw new Error("Invalid settings.json payload");
  const s = settings as { values: { key: string; value: unknown }[] };

  // Wrong-typed values are passed through on purpose; normalizePreferences rejects them per field.
  const partial: Record<string, unknown> = {};
  const toast = new Map<string, unknown>();
  for (const { key, value } of s.values) {
    const field = UI_FIELDS.get(key);
    if (field !== undefined) {
      if (!Object.hasOwn(partial, field)) partial[field] = value;
    } else if (key.startsWith(TOAST_KEY_PREFIX)) {
      const type = key.slice(TOAST_KEY_PREFIX.length);
      if (!toast.has(type)) toast.set(type, value);
    }
  }
  if (toast.size > 0) partial.toast = Object.fromEntries(toast);
  const normalized = normalizePreferences(partial as Partial<UserPreferences>);
  // The existing normalizer assigns into {}, whose __proto__ setter drops booleans.
  // Preserve this valid key here without changing normalizePreferences for other callers.
  const protoToast = toast.get("__proto__");
  if (typeof protoToast === "boolean") {
    Object.defineProperty(normalized.preferences.toast, "__proto__", {
      value: protoToast, enumerable: true, writable: true, configurable: true,
    });
  }
  return normalized;
}
