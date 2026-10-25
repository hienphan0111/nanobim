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

  it.each(["constructor", "toString", "hasOwnProperty", "__proto__"])(
    "preserves toast type %s and keeps its first value",
    (type) => {
      const r = readPreferences(frame([
        { key: `notify.toast.${type}`, value: false },
        { key: `notify.toast.${type}`, value: true },
      ]));
      expect(r.errors).toEqual([]);
      expect(Object.entries(r.preferences.toast)).toEqual([[type, false]]);
      expect(toSettingsUpdate(r.preferences).values).toContainEqual({
        key: `notify.toast.${type}`, value: false,
      });
    },
  );

  it.each(["x", "constructor", "__proto__"])(
    "reports an invalid first toast value for %s even when a later duplicate is valid",
    (type) => {
      const r = readPreferences(frame([
        { key: `notify.toast.${type}`, value: "yes" },
        { key: `notify.toast.${type}`, value: true },
      ]));
      expect(r.preferences.toast).toEqual({});
      expect(r.errors).toEqual([{ path: `/toast/${type}`, code: "notBoolean" }]);
    },
  );

  it("passes wrong JS types through for per-field fallback", () => {
    const r = readPreferences(frame([
      { key: "ui.density", value: true },
      { key: "ui.theme", value: 1 },
      { key: "ui.language", value: null },
      { key: "ui.timezoneDisplay", value: false },
      { key: "ui.panelRatio", value: "0.3" },
    ]));
    expect(r.preferences).toEqual(DEFAULT_PREFERENCES);
    expect(r.errors).toEqual(expect.arrayContaining([
      { path: "/density", code: "invalidEnum" },
      { path: "/theme", code: "emptyString" },
      { path: "/language", code: "emptyString" },
      { path: "/timezoneDisplay", code: "invalidTimezone" },
      { path: "/panelRatio", code: "outOfRange" },
    ]));
    expect(r.errors).toHaveLength(5);
  });

  it("round-trips unknown themes while resolving them to system for display", () => {
    const r = readPreferences(frame([{ key: "ui.theme", value: "sepia" }]));
    expect(r.errors).toEqual([]);
    expect(r.preferences.theme).toBe("sepia");
    expect(resolveTheme(r.preferences.theme)).toBe("system");
    expect(toSettingsUpdate(r.preferences).values).toContainEqual({ key: "ui.theme", value: "sepia" });
  });

  it("throws on an invalid payload", () => {
    const { effectiveHash: _hash, ...missingHash } = frame([]);
    expect(() => readPreferences(missingHash)).toThrow(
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
