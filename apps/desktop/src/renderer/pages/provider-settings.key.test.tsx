// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderSettingsSection } from "./provider-settings.js";
import type { ProviderSettingsApi } from "./provider-settings-controller.js";

const SCOPE = "00000000-0000-4000-8000-000000000101";
const SENTINEL = `sk-SENTINEL-${Math.random().toString(36).slice(2)}`;
const settings = (refs: string[]) => ({
  scopeId: SCOPE,
  revision: 3,
  effectiveHash: "a".repeat(64),
  values: Object.entries({
    "provider.kind": "openai_compatible",
    "provider.baseUrl": "https://llm.example.com/v1",
    "provider.model.default": "m1",
    "provider.egress.projectDocuments": false,
  }).map(([key, value]) => ({ key, value, origin: "TENANT" })),
  credentialRefs: refs,
});
const okGet = (refs = ["ref-1"]) => ({ ok: true, statusCode: 200, result: settings(refs), etag: 'W/"e1"' });
const fail = (statusCode: number, code: string) => ({
  ok: false, statusCode, error: { code, message: "Không thể hoàn tất", retryable: false },
});
const putOk = (ref = "ref-new") => ({ ok: true, statusCode: 201, result: { credentialRef: ref } });
const deferred = () => {
  let resolve!: (v: unknown) => void;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

let container: HTMLDivElement;
let root: Root;
let setItem: unknown[];
let logs: unknown[][];
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  setItem = [vi.spyOn(Storage.prototype, "setItem")];
  logs = [];
  for (const m of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logs.push(a));
  }
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function makeApi(over: { get?: unknown; put?: unknown; save?: unknown } = {}) {
  return {
    shared: {
      getSettings: vi.fn().mockResolvedValue(over.get ?? okGet()),
      putProviderCredential: vi.fn().mockResolvedValue(over.put ?? putOk()),
      saveSettings: vi.fn().mockResolvedValue(over.save ?? { ok: true, statusCode: 200, result: settings(["ref-new"]) }),
    },
  };
}
async function mount(api: ReturnType<typeof makeApi>) {
  await act(async () => {
    root.render(
      <StrictMode>
        <ProviderSettingsSection api={api as unknown as ProviderSettingsApi} scopeId={SCOPE} />
      </StrictMode>,
    );
  });
}
const keyInput = () => container.querySelector("#provider-apiKey") as HTMLInputElement;
const saveBtn = () => [...container.querySelectorAll("button")].find((b) => b.textContent === "Lưu")!;
const revertBtn = () => [...container.querySelectorAll("button")].find((b) => b.textContent === "Hoàn tác")!;
const unloadBlocked = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
const typeKey = async (value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(keyInput(), value);
    keyInput().dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const submit = async () => {
  await act(async () => saveBtn().click());
};

function expectNoSentinel() {
  expect(document.body.innerHTML).not.toContain(SENTINEL);
  for (const i of document.querySelectorAll("input")) {
    expect(i.value).not.toContain(SENTINEL);
    expect(i.defaultValue).not.toContain(SENTINEL);
  }
  expect(window.location.href).not.toContain(SENTINEL);
  expect(JSON.stringify(logs)).not.toContain(SENTINEL);
  for (const spy of setItem) expect(spy).not.toHaveBeenCalled();
}

describe("provider API key input", () => {
  it("is a labelled, empty, non-autofilled password input with a status", async () => {
    await mount(makeApi());
    const el = keyInput();
    expect(el.type).toBe("password");
    expect(el.autocomplete).toBe("off");
    expect(el.getAttribute("spellcheck")).toBe("false");
    expect(el.value).toBe("");
    expect(container.querySelector(`label[for="${el.id}"]`)).not.toBeNull();
    expect(container.textContent).toContain("Đã lưu API key");
  });

  it("shows 'Chưa có API key' without refs", async () => {
    await mount(makeApi({ get: okGet([]) }));
    expect(container.textContent).toContain("Chưa có API key");
  });

  it("a typed key enables Save; whitespace-only does not", async () => {
    await mount(makeApi());
    expect(saveBtn().disabled).toBe(true);
    await typeKey("  \n");
    expect(saveBtn().disabled).toBe(true);
    await typeKey("sk-x");
    expect(saveBtn().disabled).toBe(false);
  });

  it("a typed key activates the dirty guard, which clears on deletion and unmount", async () => {
    await mount(makeApi());
    expect(unloadBlocked()).toBe(false);
    await typeKey(SENTINEL);
    expect(unloadBlocked()).toBe(true);
    await typeKey("");
    expect(unloadBlocked()).toBe(false);
    await typeKey(SENTINEL);
    await act(async () => root.render(null));
    expect(unloadBlocked()).toBe(false);
    expectNoSentinel();
  });

  it("Revert discards a key-only draft without storing the key", async () => {
    const api = makeApi();
    await mount(api);
    await typeKey(SENTINEL);
    expect(revertBtn().disabled).toBe(false);
    await act(async () => revertBtn().click());
    expect(keyInput().value).toBe("");
    expect(saveBtn().disabled).toBe(true);
    expect(revertBtn().disabled).toBe(true);
    expect(unloadBlocked()).toBe(false);
    expect(api.shared.putProviderCredential).not.toHaveBeenCalled();
    expectNoSentinel();
  });

  it("puts the trimmed key, then saves once with [newRef]; input is empty before saveSettings resolves", async () => {
    const pendingSave = deferred();
    const api = makeApi({ save: pendingSave.promise });
    await mount(api);
    await typeKey(`  ${SENTINEL}\n`);
    await submit();
    expect(api.shared.putProviderCredential).toHaveBeenCalledTimes(1);
    expect(api.shared.putProviderCredential.mock.calls[0]![0].body).toEqual({ providerKind: "openai_compatible", apiKey: SENTINEL });
    expect(api.shared.saveSettings).toHaveBeenCalledTimes(1);
    expect(api.shared.saveSettings.mock.calls[0]![0].body.credentialRefs).toEqual(["ref-new"]);
    expect(api.shared.saveSettings.mock.calls[0]![0].header).toEqual({ "If-Match": 'W/"e1"' });
    expect(keyInput().value).toBe("");
    expectNoSentinel();
    await act(async () => pendingSave.resolve({ ok: true, statusCode: 200, result: settings(["ref-new"]) }));
    expect(keyInput().value).toBe("");
    expectNoSentinel();
  });

  it("the input is empty and the DOM sentinel-free inside the put and save mocks", async () => {
    const api = makeApi();
    const seen: [string, string, boolean][] = [];
    const snap = (where: string) => seen.push([where, keyInput().value, document.body.innerHTML.includes(SENTINEL)]);
    api.shared.putProviderCredential.mockImplementation(async () => { snap("put"); return putOk(); });
    api.shared.saveSettings.mockImplementation(async () => {
      snap("save");
      return { ok: true, statusCode: 200, result: settings(["ref-new"]) };
    });
    await mount(api);
    await typeKey(SENTINEL);
    await submit();
    expect(seen).toEqual([["put", "", false], ["save", "", false]]);
  });

  it("does not carry a typed key to another scope", async () => {
    const api = makeApi();
    await mount(api);
    await typeKey(SENTINEL);
    await act(async () => {
      root.render(
        <StrictMode>
          <ProviderSettingsSection api={api as unknown as ProviderSettingsApi} scopeId="00000000-0000-4000-8000-000000000202" />
        </StrictMode>,
      );
    });
    expect(keyInput().value).toBe("");
    expect(saveBtn().disabled).toBe(true);
    const model = container.querySelector("#provider-defaultModel") as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(model, "m2");
      model.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await submit();
    expect(api.shared.saveSettings).toHaveBeenCalledTimes(1);
    expect(api.shared.saveSettings.mock.calls[0]![0].path.scopeId).toBe("00000000-0000-4000-8000-000000000202");
    expect(api.shared.putProviderCredential).not.toHaveBeenCalled();
    expectNoSentinel();
  });

  it("saves without a key through the plain path", async () => {
    const api = makeApi();
    await mount(api);
    const model = container.querySelector("#provider-defaultModel") as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(model, "m2");
      model.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await submit();
    expect(api.shared.putProviderCredential).not.toHaveBeenCalled();
    expect(api.shared.saveSettings.mock.calls[0]![0].body.credentialRefs).toEqual(["ref-1"]);
  });

  it("kind change without key + 422 CREDENTIAL_REF_INVALID shows the new-key message", async () => {
    const api = makeApi({ save: fail(422, "CREDENTIAL_REF_INVALID") });
    await mount(api);
    const kind = container.querySelector("#provider-kind") as HTMLSelectElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(kind, "anthropic");
      kind.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await submit();
    expect(container.textContent).toContain("Đổi loại provider cần nhập API key mới");
  });

  it.each([
    [503, "Máy chủ chưa cấu hình kho khóa"],
    [403, "Cần quyền quản trị tổ chức để thay đổi provider"],
    [422, "Không thể lưu cài đặt provider."],
  ])("put %i clears the key, skips saveSettings and leaks nothing", async (status, text) => {
    const api = makeApi({ put: fail(status, "X") });
    await mount(api);
    await typeKey(SENTINEL);
    await submit();
    expect(api.shared.saveSettings).not.toHaveBeenCalled();
    expect(container.textContent).toContain(text);
    expect(keyInput().value).toBe("");
    expectNoSentinel();
  });

  it.each([[409], [422]])("save %i after a good put abandons the ref and leaks nothing", async (status) => {
    const api = makeApi({ save: fail(status, status === 409 ? "PRECONDITION_FAILED_STALE" : "VALIDATION_FAILED") });
    await mount(api);
    const loads = api.shared.getSettings.mock.calls.length;
    await typeKey(SENTINEL);
    await submit();
    expect(keyInput().value).toBe("");
    expectNoSentinel();
    if (status === 409) expect(api.shared.getSettings).toHaveBeenCalledTimes(loads + 1);
    api.shared.putProviderCredential.mockResolvedValueOnce(putOk("ref-2"));
    api.shared.saveSettings.mockResolvedValue({ ok: true, statusCode: 200, result: settings(["ref-2"]) });
    await typeKey(`${SENTINEL}-2`);
    await submit();
    expect(api.shared.putProviderCredential).toHaveBeenCalledTimes(2);
    expect(api.shared.saveSettings.mock.calls[1]![0].body.credentialRefs).toEqual(["ref-2"]);
    expectNoSentinel();
  });

  it("with the kind unset, Save with a key is blocked and the key stays", async () => {
    const get = okGet();
    get.result.values = get.result.values.filter((v) => v.key !== "provider.kind");
    const api = makeApi({ get });
    await mount(api);
    await typeKey("sk-keep");
    await submit();
    expect(api.shared.putProviderCredential).not.toHaveBeenCalled();
    expect(keyInput().value).toBe("sk-keep");
  });
});
