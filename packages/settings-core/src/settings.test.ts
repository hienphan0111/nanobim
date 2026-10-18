import { describe, expect, it } from "vitest";
import {
  DEFAULT_PREFERENCES,
  createPreferenceDraft,
  normalizePreferences,
  shouldShowToast,
  toSettingsUpdate,
} from "./index.js";

describe("preferences", () => {
  it("defaults to Asia/Ho_Chi_Minh", () => {
    expect(normalizePreferences({}).preferences.timezoneDisplay).toBe("Asia/Ho_Chi_Minh");
  });
  it("falls back on invalid timezone with a field error", () => {
    const r = normalizePreferences({ timezoneDisplay: "Mars/Olympus" });
    expect(r.preferences.timezoneDisplay).toBe("Asia/Ho_Chi_Minh");
    expect(r.errors).toEqual([{ field: "timezoneDisplay", message: expect.any(String) }]);
  });
  it("serializes only listed keys", () => {
    const body = toSettingsUpdate({ ...DEFAULT_PREFERENCES, toast: { "issue.comment": false } });
    expect(body.scope).toBe("USER");
    expect(body.credentialRefs).toEqual([]);
    expect(body.values.map((v) => v.key)).toEqual([
      "ui.density", "ui.theme", "ui.language", "ui.timezoneDisplay", "ui.panelRatio", "notify.toast.issue.comment",
    ]);
    for (const v of body.values) expect(Object.keys(v).sort()).toEqual(["key", "value"]);
  });
});

describe("shouldShowToast", () => {
  const prefs = { toast: { "issue.comment": false, "policy.required": false } };
  it("suppresses muted types", () => {
    expect(shouldShowToast({ type: "issue.comment" }, prefs, [])).toBe(false);
    expect(shouldShowToast({ type: "other" }, prefs, [])).toBe(true);
  });
  it("shows mandatory types even when muted", () => {
    expect(shouldShowToast({ type: "policy.required" }, prefs, ["policy.required"])).toBe(true);
  });
});

describe("draft", () => {
  it("tracks dirty state and does not mutate saved", () => {
    const saved = normalizePreferences({}).preferences;
    const draft = createPreferenceDraft(saved);
    expect(draft.isDirty()).toBe(false);
    draft.edit({ density: "COMPACT", toast: { a: false } });
    expect(draft.isDirty()).toBe(true);
    draft.discard();
    expect(draft.isDirty()).toBe(false);
    draft.edit({ density: "COMPACT" });
    const next = draft.commit();
    expect(next.density).toBe("COMPACT");
    expect(draft.isDirty()).toBe(false);
    expect(saved.density).toBe("COMFORTABLE");
  });
});
