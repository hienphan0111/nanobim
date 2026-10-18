export type Density = "COMFORTABLE" | "COMPACT";

export const PREFERENCE_KEYS = [
  "ui.density",
  "ui.theme",
  "ui.language",
  "ui.timezoneDisplay",
  "ui.panelRatio",
] as const;

export const TOAST_KEY_PREFIX = "notify.toast.";

export type UserPreferences = {
  density: Density;
  theme: string;
  language: string;
  /** IANA timezone used to display times. */
  timezoneDisplay: string;
  panelRatio: number;
  /** Per notification.type toast preference; absent means enabled. */
  toast: Record<string, boolean>;
};

export const DEFAULT_PREFERENCES: UserPreferences = {
  density: "COMFORTABLE",
  theme: "system",
  language: "vi",
  timezoneDisplay: "Asia/Ho_Chi_Minh",
  panelRatio: 0.5,
  toast: {},
};

export type PreferenceFieldError = { field: string; message: string };

export type NormalizedPreferences = {
  preferences: UserPreferences;
  errors: PreferenceFieldError[];
};

export type SettingsUpdateValue = { key: string; value: string | number | boolean | null };

export type SettingsUpdateBody = {
  scope: "USER";
  values: SettingsUpdateValue[];
  credentialRefs: string[];
};

export function isValidTimezone(tz: unknown): tz is string {
  if (typeof tz !== "string" || tz.trim() === "") return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function normalizePreferences(partial: Partial<UserPreferences> = {}): NormalizedPreferences {
  const errors: PreferenceFieldError[] = [];
  const base = DEFAULT_PREFERENCES;

  let timezoneDisplay = base.timezoneDisplay;
  if (partial.timezoneDisplay !== undefined) {
    if (isValidTimezone(partial.timezoneDisplay)) timezoneDisplay = partial.timezoneDisplay;
    else errors.push({ field: "timezoneDisplay", message: "Invalid IANA timezone" });
  }

  let density = base.density;
  if (partial.density !== undefined) {
    if (partial.density === "COMFORTABLE" || partial.density === "COMPACT") density = partial.density;
    else errors.push({ field: "density", message: "Density must be COMFORTABLE or COMPACT" });
  }

  let panelRatio = base.panelRatio;
  if (partial.panelRatio !== undefined) {
    if (Number.isFinite(partial.panelRatio) && partial.panelRatio > 0 && partial.panelRatio < 1) {
      panelRatio = partial.panelRatio;
    } else errors.push({ field: "panelRatio", message: "Panel ratio must be between 0 and 1" });
  }

  const str = (field: "theme" | "language"): string => {
    const v = partial[field];
    if (v === undefined) return base[field];
    if (typeof v === "string" && v !== "") return v;
    errors.push({ field, message: `${field} must be a non-empty string` });
    return base[field];
  };

  const toast: Record<string, boolean> = {};
  for (const [type, on] of Object.entries(partial.toast ?? {})) {
    if (typeof on === "boolean") toast[type] = on;
    else errors.push({ field: `toast.${type}`, message: "Toast preference must be boolean" });
  }

  return {
    preferences: { density, theme: str("theme"), language: str("language"), timezoneDisplay, panelRatio, toast },
    errors,
  };
}

/** Serialize to a settings-update.json body containing only the preference keys. */
export function toSettingsUpdate(prefs: UserPreferences): SettingsUpdateBody {
  const values: SettingsUpdateValue[] = [
    { key: "ui.density", value: prefs.density },
    { key: "ui.theme", value: prefs.theme },
    { key: "ui.language", value: prefs.language },
    { key: "ui.timezoneDisplay", value: prefs.timezoneDisplay },
    { key: "ui.panelRatio", value: prefs.panelRatio },
    ...Object.entries(prefs.toast).map(([type, on]) => ({ key: TOAST_KEY_PREFIX + type, value: on })),
  ];
  return { scope: "USER", values, credentialRefs: [] };
}
