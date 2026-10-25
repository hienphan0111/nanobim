// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderSettingsController, type ProviderSettingsApi } from "./provider-settings-controller.js";
import * as dirtyState from "../dirty-state.js";

const SCOPE = "00000000-0000-4000-8000-000000000101";
const settings = (values: Record<string, string | number | boolean>, refs: string[] = ["ref-1"]) => ({
  scopeId: SCOPE,
  revision: 3,
  effectiveHash: "a".repeat(64),
  values: Object.entries(values).map(([key, value]) => ({ key, value, origin: "TENANT" })),
  credentialRefs: refs,
});
const BASE = {
  "provider.kind": "openai_compatible",
  "provider.baseUrl": "https://llm.example.com/v1",
  "provider.model.default": "m1",
  "provider.egress.projectDocuments": true,
  "provider.budget.monthlyTokens": 1000,
};
const okGet = (result = settings(BASE), etag = 'W/"e1"') => ({ ok: true, statusCode: 200, result, etag });
const fail = (statusCode: number, code: string, extra: Record<string, unknown> = {}) => ({
  ok: false, statusCode, error: { code, message: `raw ${code}`, retryable: false, ...extra },
});
const deferred = () => {
  let resolve!: (v: unknown) => void;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};
const flush = () => new Promise((r) => setTimeout(r, 0));
const controllers: ProviderSettingsController[] = [];

function setup(over: { get?: unknown; save?: unknown; canSubmit?: () => boolean } = {}) {
  const api = {
    shared: {
      getSettings: vi.fn().mockResolvedValue(over.get ?? okGet()),
      saveSettings: vi.fn().mockResolvedValue(over.save ?? { ok: true, statusCode: 200, result: settings(BASE) }),
      putProviderCredential: vi.fn().mockResolvedValue({ ok: true, statusCode: 201, result: { credentialRef: "ref-new" } }),
    },
  };
  let n = 0;
  const c = new ProviderSettingsController(api as unknown as ProviderSettingsApi, {
    newIntentId: () => `intent-${++n}`,
    ...(over.canSubmit ? { canSubmit: over.canSubmit } : {}),
  });
  controllers.push(c);
  return { api, c };
}

afterEach(() => {
  for (const c of controllers.splice(0)) c.dispose();
  vi.restoreAllMocks();
});

describe("ProviderSettingsController", () => {
  it("load fills the draft and keeps etag and all credentialRefs", async () => {
    const { api, c } = setup({ get: okGet(settings(BASE, ["a", "b"])) });
    await c.load(SCOPE);
    expect(api.shared.getSettings).toHaveBeenCalledWith({ path: { scopeId: SCOPE } });
    expect(c.getState()).toMatchObject({
      status: "ready", dirty: false, etag: 'W/"e1"', credentialRefs: ["a", "b"],
      draft: { kind: "openai_compatible", baseUrl: "https://llm.example.com/v1", defaultModel: "m1", egressProjectDocuments: true, monthlyTokens: "1000", monthlyCostUsd: "" },
    });
  });

  it("tracks dirty on edit, clears when set back, and revert restores loaded values", async () => {
    const { c } = setup();
    await c.load(SCOPE);
    c.setField("defaultModel", "m2");
    expect(c.getState().dirty).toBe(true);
    c.setField("defaultModel", "m1");
    expect(c.getState().dirty).toBe(false);
    c.setField("egressProjectDocuments", false);
    c.setField("monthlyCostUsd", "5");
    expect(c.getState().dirty).toBe(true);
    c.revert();
    expect(c.getState().draft).toEqual(c.getState().loaded);
    expect(c.getState().dirty).toBe(false);
  });

  it("follows dirty with markDirty/markClean and dispose marks clean", async () => {
    const dirty = vi.spyOn(dirtyState, "markDirty");
    const clean = vi.spyOn(dirtyState, "markClean");
    const { c } = setup();
    await c.load(SCOPE);
    c.setField("defaultModel", "x");
    expect(dirty).toHaveBeenLastCalledWith("provider-settings");
    c.revert();
    expect(clean).toHaveBeenLastCalledWith("provider-settings");
    c.setField("defaultModel", "x");
    clean.mockClear();
    c.dispose();
    expect(clean).toHaveBeenCalledWith("provider-settings");
    expect(dirtyState.count()).toBe(0);
  });

  it("save sends If-Match, a fresh intent, current refs; success reloads and clears dirty", async () => {
    const { api, c } = setup({ get: okGet(settings(BASE, ["a", "b"])) });
    await c.load(SCOPE);
    c.setField("defaultModel", "m2");
    await c.save();
    expect(api.shared.saveSettings).toHaveBeenCalledWith(
      {
        path: { scopeId: SCOPE },
        header: { "If-Match": 'W/"e1"' },
        body: {
          scope: "TENANT",
          values: [
            { key: "provider.kind", value: "openai_compatible" },
            { key: "provider.baseUrl", value: "https://llm.example.com/v1" },
            { key: "provider.model.default", value: "m2" },
            { key: "provider.egress.projectDocuments", value: true },
            { key: "provider.budget.monthlyTokens", value: 1000 },
          ],
          credentialRefs: ["a", "b"],
        },
      },
      { intentId: "intent-1" },
    );
    expect(api.shared.getSettings).toHaveBeenCalledTimes(2);
    await c.save();
    expect(api.shared.saveSettings.mock.calls[1]![1]).toEqual({ intentId: "intent-2" });
    expect(c.getState()).toMatchObject({ dirty: false, status: "ready", saving: false });
  });

  it("omits baseUrl unless openai_compatible and sends attachRef as the only ref", async () => {
    const { api, c } = setup();
    await c.load(SCOPE);
    c.setField("kind", "anthropic");
    await c.save("new-ref");
    const body = api.shared.saveSettings.mock.calls[0]![0].body;
    expect(body.values.map((v: { key: string }) => v.key)).not.toContain("provider.baseUrl");
    expect(body.credentialRefs).toEqual(["new-ref"]);
  });

  it("maps client validation errors to fields without a request", async () => {
    const { api, c } = setup();
    await c.load(SCOPE);
    c.setField("defaultModel", "");
    c.setField("monthlyTokens", "abc");
    await c.save();
    expect(api.shared.saveSettings).not.toHaveBeenCalled();
    expect(c.getState().fieldErrors).toEqual({ defaultModel: "required", monthlyTokens: "outOfRange" });
  });

  it("403 keeps the draft and sets forbidden", async () => {
    const { c } = setup({ save: fail(403, "FORBIDDEN") });
    await c.load(SCOPE);
    c.setField("defaultModel", "m2");
    await c.save();
    expect(c.getState()).toMatchObject({ message: "forbidden", dirty: true, draft: { defaultModel: "m2" }, saving: false });
  });

  it("409 reloads exactly once, replaces the draft and sets reloaded", async () => {
    const { api, c } = setup({ save: fail(409, "PRECONDITION_FAILED_STALE") });
    await c.load(SCOPE);
    c.setField("defaultModel", "m2");
    await c.save();
    expect(api.shared.getSettings).toHaveBeenCalledTimes(2);
    expect(c.getState()).toMatchObject({ message: "reloaded", dirty: false, draft: { defaultModel: "m1" } });
  });

  it("422 VALIDATION_FAILED maps value index to the sent key; bad paths become form errors", async () => {
    const { c } = setup({
      save: fail(422, "VALIDATION_FAILED", {
        fieldErrors: [
          { path: "/values/2/value", code: "outOfRange" },
          { path: "/values/99/value", code: "x" },
          { path: "/credentialRefs/0", code: "x" },
        ],
      }),
    });
    await c.load(SCOPE);
    c.setField("defaultModel", "m2");
    await c.save();
    expect(c.getState().fieldErrors).toEqual({ defaultModel: "outOfRange" });
    expect(c.getState().error).toBe("VALIDATION_FAILED");
  });

  it("422 with only an unknown path is a form-level error", async () => {
    const { c } = setup({ save: fail(422, "VALIDATION_FAILED", { fieldErrors: [{ path: "/values/x/value", code: "required" }] }) });
    await c.load(SCOPE);
    c.setField("defaultModel", "m2");
    await c.save();
    expect(c.getState()).toMatchObject({ fieldErrors: {}, error: "VALIDATION_FAILED" });
  });

  it("422 CREDENTIAL_REF_INVALID sets kindNeedsNewKey", async () => {
    const { c } = setup({ save: fail(422, "CREDENTIAL_REF_INVALID") });
    await c.load(SCOPE);
    c.setField("defaultModel", "m2");
    await c.save();
    expect(c.getState().message).toBe("kindNeedsNewKey");
  });

  it("sends no request when canSubmit() is false", async () => {
    const { api, c } = setup({ canSubmit: () => false });
    await c.load(SCOPE);
    c.setField("defaultModel", "m2");
    await c.save();
    expect(api.shared.saveSettings).not.toHaveBeenCalled();
    expect(c.getState().message).toBe("offline");
  });

  it("without an etag Save is disabled and a load error is shown", async () => {
    const { api, c } = setup({ get: { ok: true, statusCode: 200, result: settings(BASE) } });
    await c.load(SCOPE);
    expect(c.getState()).toMatchObject({ status: "error", error: "ETAG_MISSING", canSave: false });
    await c.save();
    expect(api.shared.saveSettings).not.toHaveBeenCalled();
  });

  it("drops a late getSettings reply after dispose or after a newer load", async () => {
    const first = deferred();
    const { api, c } = setup();
    api.shared.getSettings.mockReturnValueOnce(first.promise);
    const p = c.load(SCOPE);
    await c.load(SCOPE);
    first.resolve(okGet(settings({ ...BASE, "provider.model.default": "stale" }), 'W/"old"'));
    await p;
    expect(c.getState()).toMatchObject({ etag: 'W/"e1"', draft: { defaultModel: "m1" } });

    const late = deferred();
    api.shared.getSettings.mockReturnValueOnce(late.promise);
    const q = c.load(SCOPE);
    c.dispose();
    const before = c.getState();
    late.resolve(okGet());
    await q;
    expect(c.getState()).toBe(before);
  });

  it("ignores a second save while one is in flight", async () => {
    const pending = deferred();
    const { api, c } = setup();
    await c.load(SCOPE);
    api.shared.saveSettings.mockReturnValueOnce(pending.promise);
    c.setField("defaultModel", "m2");
    const a = c.save();
    await c.save();
    expect(api.shared.saveSettings).toHaveBeenCalledTimes(1);
    pending.resolve({ ok: true, statusCode: 200, result: settings(BASE) });
    await a;
    await flush();
  });

  it("never touches web storage", async () => {
    const spies = [
      vi.spyOn(Storage.prototype, "setItem"),
      vi.spyOn(Storage.prototype, "getItem"),
    ];
    const { c } = setup();
    await c.load(SCOPE);
    c.setField("defaultModel", "m2");
    await c.save();
    c.dispose();
    for (const s of spies) expect(s).not.toHaveBeenCalled();
  });

  it("clearing loaded budgets sends null removals instead of retaining the old limits", async () => {
    const { api, c } = setup({ get: okGet(settings({ ...BASE, "provider.budget.monthlyCostUsd": 10 })) });
    await c.load(SCOPE);
    c.setField("monthlyTokens", "");
    c.setField("monthlyCostUsd", " ");
    await c.save();
    expect(api.shared.saveSettings.mock.calls[0]![0].body.values).toEqual(expect.arrayContaining([
      { key: "provider.budget.monthlyTokens", value: null },
      { key: "provider.budget.monthlyCostUsd", value: null },
    ]));
  });

  it("locks edits and Save until the success reload finishes", async () => {
    const pending = deferred();
    const reload = deferred();
    const { api, c } = setup();
    await c.load(SCOPE);
    c.setField("defaultModel", "m2");
    api.shared.saveSettings.mockReturnValueOnce(pending.promise);
    api.shared.getSettings.mockReturnValueOnce(reload.promise);
    const saving = c.save();
    c.setField("defaultModel", "unsent");
    expect(c.getState().draft.defaultModel).toBe("m2");
    const unlocked: boolean[] = [];
    const unsubscribe = c.subscribe(() => unlocked.push(c.getState().canSave));
    pending.resolve({ ok: true, statusCode: 200, result: settings(BASE) });
    await flush();
    expect(c.getState()).toMatchObject({ status: "loading", saving: true, canSave: false });
    expect(unlocked).not.toContain(true);
    await c.save();
    expect(api.shared.saveSettings).toHaveBeenCalledTimes(1);
    reload.resolve(okGet(settings({ ...BASE, "provider.model.default": "m2" })));
    await saving;
    unsubscribe();
    expect(c.getState()).toMatchObject({ saving: false, dirty: false, status: "ready" });
  });

  it("a newer load drops the old Save result and releases its in-flight lock", async () => {
    const pending = deferred();
    const { api, c } = setup();
    await c.load(SCOPE);
    c.setField("defaultModel", "m2");
    api.shared.saveSettings.mockReturnValueOnce(pending.promise);
    const saving = c.save();
    await c.load(SCOPE);
    await c.save();
    expect(api.shared.saveSettings).toHaveBeenCalledTimes(1);
    pending.resolve(fail(409, "PRECONDITION_FAILED_STALE"));
    await saving;
    expect(api.shared.getSettings).toHaveBeenCalledTimes(2);
    expect(c.getState()).toMatchObject({ saving: false, canSave: true, message: null, error: null, draft: { defaultModel: "m1" } });
  });

  it("drops a Save reply after dispose without reloading or publishing", async () => {
    const pending = deferred();
    const { api, c } = setup();
    await c.load(SCOPE);
    api.shared.saveSettings.mockReturnValueOnce(pending.promise);
    const saving = c.save();
    c.dispose();
    const before = c.getState();
    pending.resolve({ ok: true, statusCode: 200, result: settings(BASE) });
    await saving;
    expect(c.getState()).toBe(before);
    expect(api.shared.getSettings).toHaveBeenCalledTimes(1);
  });

  describe("saveWithKey", () => {
    it("puts the key for the draft kind, then saves once with [newRef] and If-Match, in that order", async () => {
      const { api, c } = setup();
      await c.load(SCOPE);
      c.setField("kind", "openai");
      const order: string[] = [];
      api.shared.putProviderCredential.mockImplementation(async () => {
        order.push("put");
        return { ok: true, statusCode: 201, result: { credentialRef: "ref-new" } };
      });
      api.shared.saveSettings.mockImplementation(async () => {
        order.push("save");
        return { ok: true, statusCode: 200, result: settings(BASE, ["ref-new"]) };
      });
      await c.saveWithKey("sk-test-XYZ");
      expect(order).toEqual(["put", "save"]);
      expect(api.shared.putProviderCredential).toHaveBeenCalledTimes(1);
      expect(api.shared.putProviderCredential).toHaveBeenCalledWith(
        { header: {}, body: { providerKind: "openai", apiKey: "sk-test-XYZ" } }, { intentId: "intent-1" },
      );
      expect(api.shared.saveSettings).toHaveBeenCalledTimes(1);
      const arg = api.shared.saveSettings.mock.calls[0]![0];
      expect(arg.body.credentialRefs).toEqual(["ref-new"]);
      expect(arg.header).toEqual({ "If-Match": 'W/"e1"' });
      expect(JSON.stringify(c.getState())).not.toContain("sk-test-XYZ");
    });

    it("does not put when client validation fails", async () => {
      const { api, c } = setup({ get: okGet(settings({ "provider.model.default": "m1" })) });
      await c.load(SCOPE);
      const blocked = vi.fn();
      await c.saveWithKey("sk-x", blocked);
      expect(api.shared.putProviderCredential).not.toHaveBeenCalled();
      expect(blocked).toHaveBeenCalledTimes(1);
      expect(c.getState().fieldErrors.kind).toBe("required");
    });

    it.each([
      [503, "keyStoreUnavailable", null],
      [403, "forbidden", null],
      [422, null, "VALIDATION_FAILED"],
    ])("put %i stops before saveSettings and settles", async (status, message, error) => {
      const { api, c } = setup();
      await c.load(SCOPE);
      api.shared.putProviderCredential.mockResolvedValue(fail(status, "X", { message: "echo sk-x" }));
      await c.saveWithKey("sk-x");
      expect(api.shared.saveSettings).not.toHaveBeenCalled();
      expect(c.getState()).toMatchObject({ message, error, saving: false });
      expect(JSON.stringify(c.getState())).not.toContain("sk-x");
    });

    it("abandons a put result superseded by a newer load", async () => {
      const { api, c } = setup();
      await c.load(SCOPE);
      let resolvePut!: (v: unknown) => void;
      api.shared.putProviderCredential.mockReturnValue(new Promise((r) => { resolvePut = r; }));
      const saving = c.saveWithKey("sk-late");
      await c.load(SCOPE);
      resolvePut({ ok: true, statusCode: 201, result: { credentialRef: "ref-old" } });
      await saving;
      expect(api.shared.saveSettings).not.toHaveBeenCalled();
      expect(c.getState().saving).toBe(false);
    });

    it("abandons the ref when save fails and mints a new one next time", async () => {
      const { api, c } = setup();
      await c.load(SCOPE);
      api.shared.saveSettings.mockResolvedValueOnce(fail(409, "PRECONDITION_FAILED_STALE"));
      await c.saveWithKey("sk-a");
      expect(c.getState().message).toBe("reloaded");
      c.setField("defaultModel", "m2");
      api.shared.putProviderCredential.mockResolvedValueOnce({ ok: true, statusCode: 201, result: { credentialRef: "ref-2" } });
      await c.saveWithKey("sk-b");
      expect(api.shared.putProviderCredential).toHaveBeenCalledTimes(2);
      expect(api.shared.saveSettings.mock.calls[1]![0].body.credentialRefs).toEqual(["ref-2"]);
    });

    it("save without a key keeps current refs and shows the kind-change message on CREDENTIAL_REF_INVALID", async () => {
      const { api, c } = setup();
      await c.load(SCOPE);
      c.setField("kind", "anthropic");
      api.shared.saveSettings.mockResolvedValueOnce(fail(422, "CREDENTIAL_REF_INVALID"));
      await c.save();
      expect(api.shared.putProviderCredential).not.toHaveBeenCalled();
      expect(api.shared.saveSettings.mock.calls[0]![0].body.credentialRefs).toEqual(["ref-1"]);
      expect(c.getState().message).toBe("kindNeedsNewKey");
    });
  });
});
