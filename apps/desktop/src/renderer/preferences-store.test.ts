import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PREFERENCES } from "@mach-bim/settings-core";
import { PreferencesStore } from "./preferences-store.js";

const USER = "11111111-1111-4111-8111-111111111111";
const USER2 = "22222222-2222-4222-8222-222222222222";

const settings = (values: Record<string, unknown>) => ({
  scopeId: USER,
  revision: 1,
  effectiveHash: "a".repeat(64),
  values: Object.entries(values).map(([key, value]) => ({ key, value, origin: "USER" })),
  credentialRefs: [],
});
const okGet = (values: Record<string, unknown>) => ({ ok: true, statusCode: 200, result: settings(values), etag: 'W/"e1"' });
const deferred = () => {
  let resolve!: (v: unknown) => void;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};
const flush = () => new Promise((r) => setTimeout(r, 0));

function setup(get: unknown = okGet({}), opts: { authState?: string; user?: string; userId?: string } = {}) {
  let bootstrap: { authState: string; userId: string | null } = {
    authState: opts.authState ?? "SIGNED_IN",
    userId: opts.userId ?? "u-1",
  };
  let settingsScopeIds: { user?: string } | undefined = opts.user ? { user: opts.user } : undefined;
  const listeners = new Set<() => void>();
  const auth = {
    getState: () => ({ bootstrap }),
    get settingsScopeIds() { return settingsScopeIds; },
    subscribe: (l: () => void) => { listeners.add(l); return () => listeners.delete(l); },
  };
  const emit = (next: { authState?: string; userId?: string | null; user?: string }) => {
    bootstrap = { authState: next.authState ?? bootstrap.authState, userId: next.userId === undefined ? bootstrap.userId : next.userId };
    if ("user" in next) settingsScopeIds = next.user === undefined ? undefined : { user: next.user };
    for (const l of [...listeners]) l();
  };
  const getSettings = vi.fn(typeof get === "function" ? (get as () => Promise<unknown>) : () => Promise.resolve(get));
  const api = { shared: { getSettings } } as never;
  const store = new PreferencesStore();
  const unbind = store.bindToAuth(auth, api);
  return { store, emit, getSettings, unbind };
}

afterEach(() => vi.restoreAllMocks());

describe("PreferencesStore", () => {
  it("never loads while signed out or without a user scope id", async () => {
    const a = setup(okGet({}), { authState: "SIGNED_OUT", user: USER });
    const b = setup(okGet({}), { authState: "SIGNED_IN" });
    await flush();
    expect(a.getSettings).not.toHaveBeenCalled();
    expect(b.getSettings).not.toHaveBeenCalled();
    expect(a.store.getState()).toEqual(DEFAULT_PREFERENCES);
    expect(b.store.getState()).toEqual(DEFAULT_PREFERENCES);
  });

  it("loads exactly once per sign-in, ignoring same-id bootstrap refreshes", async () => {
    const { store, emit, getSettings } = setup(okGet({ "ui.theme": "dark" }), { user: USER });
    await flush();
    emit({}); emit({ user: USER });
    await flush();
    expect(getSettings).toHaveBeenCalledTimes(1);
    expect(getSettings).toHaveBeenCalledWith({ path: { scopeId: USER } });
    expect(store.getState().theme).toBe("dark");
  });

  it("loads once when the scope id appears after sign-in", async () => {
    const { emit, getSettings } = setup(okGet({}));
    emit({});
    expect(getSettings).not.toHaveBeenCalled();
    emit({ user: USER });
    emit({ user: USER });
    await flush();
    expect(getSettings).toHaveBeenCalledTimes(1);
  });

  it("reloads for a new sign-in, resets and notifies on sign-out", async () => {
    const { store, emit, getSettings } = setup(okGet({ "ui.theme": "dark" }), { user: USER });
    await flush();
    const listener = vi.fn();
    store.subscribe(listener);
    emit({ authState: "SIGNED_OUT" });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getState()).toEqual(DEFAULT_PREFERENCES);
    emit({ authState: "SIGNED_IN" });
    await flush();
    expect(getSettings).toHaveBeenCalledTimes(2);
    expect(store.getState().theme).toBe("dark");
  });

  it("resets and reloads when userId or scope id changes while signed in", async () => {
    const { emit, getSettings } = setup(okGet({}), { user: USER });
    await flush();
    emit({ userId: "u-2" });
    emit({ user: USER2 });
    await flush();
    expect(getSettings).toHaveBeenCalledTimes(3);
    expect(getSettings).toHaveBeenLastCalledWith({ path: { scopeId: USER2 } });
  });

  it("falls back per field: DENSE density becomes COMFORTABLE, valid theme is kept", async () => {
    const { store } = setup(okGet({ "ui.density": "DENSE", "ui.theme": "dark" }), { user: USER });
    await flush();
    expect(store.getState().density).toBe("COMFORTABLE");
    expect(store.getState().theme).toBe("dark");
  });

  it.each([
    ["error frame", { ok: false, statusCode: 403, error: { code: "FORBIDDEN", message: "x", retryable: false } }],
    ["thrown error", () => Promise.reject(new Error("boom"))],
    ["invalid payload", { ok: true, statusCode: 200, result: { nope: 1 }, etag: 'W/"e"' }],
    ["missing etag", { ok: true, statusCode: 200, result: settings({ "ui.theme": "dark" }) }],
  ])("keeps defaults without logging on %s", async (_n, get) => {
    const spies = (["log", "warn", "error", "info", "debug"] as const).map((m) => vi.spyOn(console, m));
    const { store, emit, getSettings } = setup(get, { user: USER });
    await flush();
    emit({});
    emit({ user: USER });
    await flush();
    expect(getSettings).toHaveBeenCalledTimes(1);
    expect(store.getState()).toEqual(DEFAULT_PREFERENCES);
    for (const s of spies) expect(s).not.toHaveBeenCalled();
  });

  it("discards a reply that resolves after sign-out", async () => {
    const d = deferred();
    const { store, emit } = setup(() => d.promise, { user: USER });
    emit({ authState: "SIGNED_OUT" });
    d.resolve(okGet({ "ui.theme": "dark" }));
    await flush();
    expect(store.getState()).toEqual(DEFAULT_PREFERENCES);
  });

  it.each([{ userId: "u-2" }, { user: USER2 }])("discards the old reply after an identity change: %j", async (next) => {
    const oldLoad = deferred();
    const newLoad = deferred();
    const get = vi.fn().mockReturnValueOnce(oldLoad.promise).mockReturnValueOnce(newLoad.promise);
    const { store, emit, getSettings } = setup(get, { user: USER });
    emit(next);
    expect(getSettings).toHaveBeenCalledTimes(2);
    newLoad.resolve(okGet({ "ui.theme": "light" }));
    await flush();
    oldLoad.resolve(okGet({ "ui.theme": "dark" }));
    await flush();
    expect(store.getState().theme).toBe("light");
  });

  it("discards pending replies and removes the auth listener on unbind", async () => {
    const d = deferred();
    const { store, emit, unbind, getSettings } = setup(() => d.promise, { user: USER });
    unbind();
    emit({ user: USER2 });
    d.resolve(okGet({ "ui.theme": "dark" }));
    await flush();
    expect(getSettings).toHaveBeenCalledTimes(1);
    expect(store.getState()).toEqual(DEFAULT_PREFERENCES);
  });

  it("does not overwrite a successful save with a pending load", async () => {
    const d = deferred();
    const { store } = setup(() => d.promise, { user: USER });
    store.set({ ...DEFAULT_PREFERENCES, theme: "light" });
    d.resolve(okGet({ "ui.theme": "dark" }));
    await flush();
    expect(store.getState().theme).toBe("light");
  });

  it("returns frozen state and supports set/reset", () => {
    const store = new PreferencesStore();
    expect(Object.isFrozen(store.getState())).toBe(true);
    store.set({ ...DEFAULT_PREFERENCES, theme: "dark" });
    expect(store.getState().theme).toBe("dark");
    store.reset();
    expect(store.getState()).toEqual(DEFAULT_PREFERENCES);
  });
});
