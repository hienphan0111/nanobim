import { describe, expect, it } from "vitest";
import { DEFAULT_PREFERENCES, readPreferences, resolveTheme, toSettingsUpdate } from "./index.js";

const hash = "a".repeat(64);
const frame = (values: { key: string; value: unknown }[]) => ({
  scopeId: "00000000-0000-4000-8000-000000000101",
  revision: 2,
  effectiveHash: hash,
  values: values.map((v) => ({ ...v, origin: "USER" })),
  credentialRefs: [],
});

describe("readPreferences", () => {
  it("maps all ui and toast keys, ignoring provider keys", () => {
    const r = readPreferences(
      frame([
        { key: "ui.density", value: "COMPACT" },
        { key: "ui.theme", value: "dark" },
        { key: "ui.language", value: "en" },
        { key: "ui.timezoneDisplay", value: "Europe/Paris" },
        { key: "ui.panelRatio", value: 0.3 },
        { key: "notify.toast.a", value: false },
        { key: "notify.toast.b", value: true },
        { key: "provider.kind", value: "openai" },
      ]),
    );
    expect(r.errors).toEqual([]);
    expect(r.preferences).toEqual({
      density: "COMPACT", theme: "dark", language: "en", timezoneDisplay: "Europe/Paris",
      panelRatio: 0.3, toast: { a: false, b: true },
    });
    const update = toSettingsUpdate(r.preferences).values;
    expect(update).toContainEqual({ key: "ui.panelRatio", value: 0.3 });
    expect(update).toContainEqual({ key: "notify.toast.a", value: false });
    expect(update).toContainEqual({ key: "notify.toast.b", value: true });
  });

  it("returns defaults without ui keys", () => {
    const r = readPreferences(frame([{ key: "provider.kind", value: "openai" }]));
    expect(r).toEqual({ preferences: DEFAULT_PREFERENCES, errors: [] });
  });

  it("falls back per field with error codes", () => {
    const r = readPreferences(
      frame([
        { key: "ui.density", value: "DENSE" },
        { key: "ui.timezoneDisplay", value: "Mars/Base" },
        { key: "ui.panelRatio", value: 2 },
        { key: "ui.theme", value: "" },
        { key: "ui.language", value: "en" },
        { key: "notify.toast.x", value: "yes" },
      ]),
    );
    expect(r.preferences).toEqual({ ...DEFAULT_PREFERENCES, language: "en" });
    expect(r.errors.map((e) => e.code).sort()).toEqual(
      ["emptyString", "invalidEnum", "invalidTimezone", "notBoolean", "outOfRange"].sort(),
    );
  });

  it("first duplicate key wins", () => {
    const r = readPreferences(
      frame([{ key: "ui.theme", value: "dark" }, { key: "ui.theme", value: "light" }]),
    );
    expect(r.preferences.theme).toBe("dark");
  });

  it("throws on an invalid payload", () => {
    expect(() => readPreferences({ scopeId: "x", revision: 1, values: [], credentialRefs: [] })).toThrow(
      "Invalid settings.json payload",
    );
  });
});

describe("resolveTheme", () => {
  it("keeps known themes and maps others to system", () => {
    expect(resolveTheme("dark")).toBe("dark");
    expect(resolveTheme("light")).toBe("light");
    expect(resolveTheme("system")).toBe("system");
    expect(resolveTheme("sepia")).toBe("system");
  });
});
