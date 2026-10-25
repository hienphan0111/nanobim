// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppearanceSettingsController, APPEARANCE_DIRTY_KEY, type AppearanceSettingsApi } from "./appearance-settings-controller.js";
import { applyAppearance } from "../appearance.js";
import { PreferencesStore } from "../preferences-store.js";
import * as dirtyState from "../dirty-state.js";

const SCOPE = "00000000-0000-4000-8000-000000000201";
const settings = (over: Record<string, string | number | boolean> = {}) => ({
  scopeId: SCOPE,
  revision: 2,
  effectiveHash: "a".repeat(64),
  values: Object.entries({
    "ui.density": "COMFORTABLE", "ui.theme": "light", "ui.language": "vi", "ui.timezoneDisplay": "Asia/Ho_Chi_Minh",
    "ui.panelRatio": 0.3, "notify.toast.issue.assigned": false, ...over,
  }).map(([key, value]) => ({ key, value, origin: "USER" })),
  credentialRefs: [],
});
const okGet = (result = settings(), etag = 'W/"e1"') => ({ ok: true, statusCode: 200, result, etag });
const fail = (statusCode: number, code: string, extra: Record<string, unknown> = {}) => ({
  ok: false, statusCode, error: { code, message: `raw ${code}`, retryable: false, ...extra },
});
const deferred = () => {
  let resolve!: (v: unknown) => void;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};
const controllers: AppearanceSettingsController[] = [];

function setup(over: { get?: unknown; save?: unknown } = {}) {
  const api = {
    shared: {
      getSettings: vi.fn().mockResolvedValue(over.get ?? okGet()),
      saveSettings: vi.fn().mockResolvedValue(over.save ?? { ok: true, statusCode: 200, result: settings(), etag: 'W/"e2"' }),
    },
  };
  const store = new PreferencesStore();
  const setSpy = vi.spyOn(store, "set");
  const apply = vi.fn(applyAppearance);
  let n = 0;
  const c = new AppearanceSettingsController(api as unknown as AppearanceSettingsApi, SCOPE, {
    store, apply, newIntentId: () => `intent-${++n}`,
  });
  controllers.push(c);
  return { api, c, store, setSpy, apply };
}

afterEach(() => {
  for (const c of controllers.splice(0)) c.dispose();
  vi.restoreAllMocks();
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.density;
});

describe("AppearanceSettingsController", () => {
  it("is clean after load; edit toggles dirty/canSave/canRevert and editing back cleans", async () => {
    const { c } = setup();
    await c.load();
    expect(c.getState()).toMatchObject({ status: "ready", etag: 'W/"e1"', dirty: false, canSave: false, canRevert: false });
    c.edit({ density: "COMPACT" });
    expect(c.getState()).toMatchObject({ dirty: true, canSave: true, canRevert: true });
    c.edit({ density: "COMFORTABLE" });
    expect(c.getState()).toMatchObject({ dirty: false, canSave: false, canRevert: false });
  });

  it("previews on edit, restores on revert, dispose and failed save", async () => {
    const root = document.documentElement;
    const { c, apply } = setup({ save: fail(500, "BOOM") });
    await c.load();
    c.edit({ theme: "dark" });
    expect(root.dataset.theme).toBe("dark");
    c.revert();
    expect(root.dataset.theme).toBe("light");
    c.edit({ theme: "dark" });
    await c.save();
    expect(c.getState().error).toBe("BOOM");
    expect(c.getState().draft.theme).toBe("dark");
    expect(root.dataset.theme).toBe("light");
    c.edit({ theme: "dark" });
    expect(root.dataset.theme).toBe("dark");
    c.dispose();
    expect(root.dataset.theme).toBe("light");
    expect(apply).toHaveBeenCalled();
  });

  it("saves with If-Match and the full body, updates the store and marks clean", async () => {
    const { api, c, setSpy } = setup();
    const clean = vi.spyOn(dirtyState, "markClean");
    await c.load();
    c.edit({ density: "COMPACT" });
    await c.save();
    const [req, opts] = api.shared.saveSettings.mock.calls[0]!;
    expect(req.path).toEqual({ scopeId: SCOPE });
    expect(req.header).toEqual({ "If-Match": 'W/"e1"' });
    expect(req.body.values).toContainEqual({ key: "ui.panelRatio", value: 0.3 });
    expect(req.body.values).toContainEqual({ key: "notify.toast.issue.assigned", value: false });
    expect(req.body.values).toContainEqual({ key: "ui.density", value: "COMPACT" });
    expect(opts).toEqual({ intentId: "intent-1" });
    expect(setSpy).toHaveBeenCalledWith(expect.objectContaining({ density: "COMPACT", panelRatio: 0.3 }));
    expect(c.getState()).toMatchObject({ dirty: false, saving: false, etag: 'W/"e2"' });
    expect(clean).toHaveBeenCalledWith(APPEARANCE_DIRTY_KEY);
  });

  it("marks dirty while edited", async () => {
    const { c } = setup();
    const dirty = vi.spyOn(dirtyState, "markDirty");
    await c.load();
    c.edit({ density: "COMPACT" });
    expect(dirty).toHaveBeenCalledWith(APPEARANCE_DIRTY_KEY);
  });

  it("applies the saved appearance when retrying a failed save without another edit", async () => {
    const { api, c } = setup({ save: fail(500, "BOOM") });
    await c.load();
    c.edit({ theme: "dark" });
    await c.save();
    expect(document.documentElement.dataset.theme).toBe("light");
    api.shared.saveSettings.mockResolvedValueOnce(okGet(settings({ "ui.theme": "dark" }), 'W/"e2"'));
    await c.save();
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(c.getState()).toMatchObject({ dirty: false, error: null });
  });

  it("reloads when the save reply has no etag", async () => {
    const { api, c, store } = setup({ save: { ok: true, statusCode: 200, result: settings() } });
    await c.load();
    api.shared.getSettings.mockResolvedValueOnce(okGet(settings({ "ui.density": "COMPACT", "ui.panelRatio": 0.4 }), 'W/"e2"'));
    c.edit({ density: "COMPACT" });
    await c.save();
    expect(api.shared.getSettings).toHaveBeenCalledTimes(2);
    expect(c.getState().message).toBeNull();
    expect(store.getState().density).toBe("COMPACT");
    expect(store.getState().panelRatio).toBe(0.4);
    expect(c.getState()).toMatchObject({ dirty: false, etag: 'W/"e2"' });
  });

  it("keeps a confirmed save committed when its missing-etag reload fails", async () => {
    const { api, c, store } = setup({ save: { ok: true, statusCode: 200, result: settings() } });
    await c.load();
    c.edit({ theme: "dark" });
    api.shared.getSettings.mockRejectedValueOnce({ code: "OFFLINE" });
    await c.save();
    expect(store.getState().theme).toBe("dark");
    expect(c.getState()).toMatchObject({ status: "error", error: "OFFLINE", dirty: false, etag: null });
    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  it.each(["load", "conflict"])("restores preview and retains a revertible dirty draft after a failed %s reload", async (source) => {
    const { api, c } = setup({ save: fail(409, "CONFLICT") });
    await c.load();
    c.edit({ theme: "dark" });
    api.shared.getSettings.mockRejectedValueOnce({ code: "OFFLINE" });
    await (source === "load" ? c.load() : c.save());
    expect(c.getState()).toMatchObject({ status: "error", error: "OFFLINE", dirty: true, canRevert: true });
    expect(c.getState().draft.theme).toBe("dark");
    expect(dirtyState.count()).toBe(1);
    expect(document.documentElement.dataset.theme).toBe("light");
    c.revert();
    expect(c.getState()).toMatchObject({ dirty: false, canRevert: false });
    expect(c.getState().draft.theme).toBe("light");
  });

  it.each([409, 428])("%i reloads once, discards the draft and reports reloaded", async (code) => {
    const { api, c } = setup({ save: fail(code, "CONFLICT") });
    await c.load();
    api.shared.getSettings.mockResolvedValueOnce(okGet(settings({ "ui.theme": "dark" }), 'W/"e9"'));
    c.edit({ density: "COMPACT" });
    await c.save();
    expect(api.shared.getSettings).toHaveBeenCalledTimes(2);
    expect(c.getState()).toMatchObject({ message: "reloaded", dirty: false, etag: 'W/"e9"', saving: false });
    expect(c.getState().draft.density).toBe("COMFORTABLE");
    expect(c.getState().draft.theme).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  it("maps 422 value paths to fields and everything else to VALIDATION_FAILED", async () => {
    const e = (path: string) => ({ path, code: "invalidEnum" });
    const { c } = setup({ save: fail(422, "VALIDATION_FAILED", { fieldErrors: [e("/values/0/value"), e("/values/9/value")] }) });
    await c.load();
    c.edit({ density: "COMPACT" });
    await c.save();
    expect(c.getState().fieldErrors).toEqual({ density: "invalidEnum" });
    expect(c.getState().error).toBe("VALIDATION_FAILED");
    expect(document.documentElement.dataset.density).toBe("comfortable");
  });

  it.each(["/values/4/value", "/scope"])("422 at %s is a form error", async (path) => {
    const { c } = setup({ save: fail(422, "VALIDATION_FAILED", { fieldErrors: [{ path, code: "outOfRange" }] }) });
    await c.load();
    c.edit({ density: "COMPACT" });
    await c.save();
    expect(c.getState()).toMatchObject({ fieldErrors: {}, error: "VALIDATION_FAILED" });
  });

  it("422 with no fieldErrors is a form error", async () => {
    const { c } = setup({ save: fail(422, "VALIDATION_FAILED") });
    await c.load();
    c.edit({ density: "COMPACT" });
    await c.save();
    expect(c.getState().error).toBe("VALIDATION_FAILED");
  });

  it.each([[403, "forbidden"], [404, "notFound"]] as const)("%i sets message %s without retry", async (code, message) => {
    const { api, c } = setup({ save: fail(code, "X") });
    await c.load();
    c.edit({ density: "COMPACT" });
    await c.save();
    expect(c.getState()).toMatchObject({ message, dirty: true });
    expect(c.getState().error).not.toBeNull();
    expect(api.shared.saveSettings).toHaveBeenCalledTimes(1);
    expect(api.shared.getSettings).toHaveBeenCalledTimes(1);
  });

  it("double save issues one request and ignores edit/revert while saving", async () => {
    const d = deferred();
    const { api, c } = setup();
    await c.load();
    api.shared.saveSettings.mockReturnValueOnce(d.promise);
    c.edit({ density: "COMPACT" });
    const p = c.save();
    void c.save();
    c.edit({ density: "COMFORTABLE" });
    c.revert();
    expect(c.getState().draft.density).toBe("COMPACT");
    d.resolve({ ok: true, statusCode: 200, result: settings(), etag: 'W/"e2"' });
    await p;
    expect(api.shared.saveSettings).toHaveBeenCalledTimes(1);
  });

  it("drops a save reply after dispose", async () => {
    const d = deferred();
    const { api, c, setSpy } = setup();
    await c.load();
    api.shared.saveSettings.mockReturnValueOnce(d.promise);
    c.edit({ density: "COMPACT" });
    const p = c.save();
    c.dispose();
    const before = c.getState();
    d.resolve({ ok: true, statusCode: 200, result: settings(), etag: 'W/"e2"' });
    await p;
    expect(setSpy).not.toHaveBeenCalled();
    expect(c.getState()).toBe(before);
  });

  it("drops a load reply after dispose", async () => {
    const d = deferred();
    const { api, c } = setup();
    api.shared.getSettings.mockReturnValueOnce(d.promise);
    const p = c.load();
    c.dispose();
    d.resolve(okGet());
    await p;
    expect(c.getState().status).toBe("loading");
  });

  it.each(["load", "save"])("discards a %s reply superseded by a newer load", async (source) => {
    const d = deferred();
    const { api, c, setSpy, apply } = setup();
    await c.load();
    c.edit({ theme: "dark" });
    if (source === "load") api.shared.getSettings.mockReturnValueOnce(d.promise);
    else api.shared.saveSettings.mockReturnValueOnce(d.promise);
    const pending = source === "load" ? c.load() : c.save();
    api.shared.getSettings.mockResolvedValueOnce(okGet(settings({ "ui.theme": "system" }), 'W/"new"'));
    await c.load();
    apply.mockClear();
    d.resolve(okGet(settings({ "ui.theme": "dark" }), 'W/"old"'));
    await pending;
    expect(c.getState()).toMatchObject({ status: "ready", etag: 'W/"new"', dirty: false, saving: false });
    expect(c.getState().draft.theme).toBe("system");
    expect(setSpy).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });

  it("missing etag is a form error and cannot save", async () => {
    const { c } = setup({ get: okGet(settings(), "") });
    await c.load();
    expect(c.getState()).toMatchObject({ status: "error", error: "ETAG_MISSING", canSave: false });
  });

  it("blocks invalid timezone and non-vi language", async () => {
    const { api, c } = setup();
    await c.load();
    c.edit({ timezoneDisplay: "Not/AZone" });
    expect(c.getState().fieldErrors.timezoneDisplay).toBe("invalidTimezone");
    await c.save();
    c.edit({ timezoneDisplay: "Asia/Ho_Chi_Minh", language: "en" });
    expect(c.getState().fieldErrors).toEqual({ language: "invalidEnum" });
    await c.save();
    expect(api.shared.saveSettings).not.toHaveBeenCalled();
    c.edit({ language: "vi" });
    expect(c.getState().fieldErrors).toEqual({});
  });

  it("dispose marks clean", async () => {
    const { c } = setup();
    const clean = vi.spyOn(dirtyState, "markClean");
    await c.load();
    c.edit({ density: "COMPACT" });
    c.dispose();
    expect(clean).toHaveBeenLastCalledWith(APPEARANCE_DIRTY_KEY);
    expect(dirtyState.count()).toBe(0);
  });
});
