// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderSettingsSection } from "./provider-settings.js";
import { pageRegistry, type PageProps } from "./registry.js";
import { PreferencesStore } from "../preferences-store.js";
import type { ProviderSettingsApi } from "./provider-settings-controller.js";

const SCOPE = "00000000-0000-4000-8000-000000000101";
const settings = (values: Record<string, string | number | boolean>) => ({
  scopeId: SCOPE,
  revision: 3,
  effectiveHash: "a".repeat(64),
  values: Object.entries(values).map(([key, value]) => ({ key, value, origin: "TENANT" })),
  credentialRefs: ["ref-1"],
});
const BASE = {
  "provider.kind": "openai_compatible",
  "provider.baseUrl": "https://llm.example.com/v1",
  "provider.model.default": "m1",
  "provider.egress.projectDocuments": false,
  "provider.budget.monthlyTokens": 1000,
};
const okGet = (values: Record<string, string | number | boolean> = BASE) => ({
  ok: true, statusCode: 200, result: settings(values), etag: 'W/"e1"',
});
const fail = (statusCode: number, code: string, extra: Record<string, unknown> = {}) => ({
  ok: false, statusCode, error: { code, message: `raw ${code}`, retryable: false, ...extra },
});

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function makeApi(over: { get?: unknown; save?: unknown } = {}) {
  return {
    shared: {
      getSettings: vi.fn().mockResolvedValue(over.get ?? okGet()),
      saveSettings: vi.fn().mockResolvedValue(over.save ?? { ok: true, statusCode: 200, result: settings(BASE) }),
      testConnection: vi.fn(),
    },
  };
}
async function mount(api: ReturnType<typeof makeApi>, offlineDecision?: PageProps["offlineDecision"], preferences?: PreferencesStore) {
  await act(async () => {
    root.render(
      <StrictMode>
        <ProviderSettingsSection api={api as unknown as ProviderSettingsApi} scopeId={SCOPE} offlineDecision={offlineDecision} preferences={preferences} />
      </StrictMode>,
    );
  });
}
const q = (name: string) => container.querySelector(`#provider-${name}`) as HTMLInputElement;
const btn = (label: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === label)!;
const type = async (el: HTMLInputElement | HTMLSelectElement, value: string) => {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
};
const click = async (el: HTMLElement) => {
  await act(async () => el.click());
};
/** Finds the control through its <label for>, like getByLabelText. */
function label(text: string): HTMLInputElement {
  const l = [...container.querySelectorAll("label")].find((x) => x.textContent === text);
  const el = l && container.querySelector(`#${l.htmlFor}`);
  if (!el) throw new Error(`No control labelled ${text}`);
  return el as HTMLInputElement;
}

describe("ProviderSettingsSection", () => {
  it("loads values; every input has an accessible name; egress unchecked by default", async () => {
    await mount(makeApi());
    expect(label("Loại provider").value).toBe("openai_compatible");
    expect((label("Địa chỉ máy chủ (Base URL)") as HTMLInputElement).required).toBe(true);
    expect((label("Model mặc định") as HTMLInputElement).value).toBe("m1");
    expect((label("Cho phép gửi tài liệu dự án tới provider") as HTMLInputElement).checked).toBe(false);
    expect((label("Hạn mức token hằng tháng") as HTMLInputElement).value).toBe("1000");
    expect((label("Hạn mức chi phí hằng tháng (USD)") as HTMLInputElement).value).toBe("");
  });

  it("shows baseUrl only for openai_compatible and keeps its draft on switching away", async () => {
    const api = makeApi();
    await mount(api);
    await type(label("Loại provider"), "anthropic");
    expect(q("baseUrl")).toBeNull();
    await type(label("Loại provider"), "openai_compatible");
    expect(q("baseUrl").value).toBe("https://llm.example.com/v1");
    await type(label("Loại provider"), "openai");
    await click(btn("Lưu"));
    const body = api.shared.saveSettings.mock.calls[0]![0].body;
    expect(body.values.map((v: { key: string }) => v.key)).not.toContain("provider.baseUrl");
  });

  it("Save and Revert are disabled until a field changes; revert restores inputs", async () => {
    await mount(makeApi());
    expect(btn("Lưu").disabled).toBe(true);
    expect(btn("Hoàn tác").disabled).toBe(true);
    await type(q("defaultModel"), "m2");
    expect(btn("Lưu").disabled).toBe(false);
    expect(btn("Hoàn tác").disabled).toBe(false);
    await click(btn("Hoàn tác"));
    expect(q("defaultModel").value).toBe("m1");
    expect(btn("Lưu").disabled).toBe(true);
  });

  it("save success shows reloaded values with buttons disabled again", async () => {
    const api = makeApi();
    api.shared.saveSettings.mockImplementation(async () => {
      api.shared.getSettings.mockResolvedValue(okGet({ ...BASE, "provider.model.default": "m2" }));
      return { ok: true, statusCode: 200, result: settings(BASE) };
    });
    await mount(api);
    await type(q("defaultModel"), "m2");
    await click(btn("Lưu"));
    expect(api.shared.saveSettings).toHaveBeenCalledTimes(1);
    expect(q("defaultModel").value).toBe("m2");
    expect(btn("Lưu").disabled).toBe(true);
    expect(btn("Hoàn tác").disabled).toBe(true);
  });

  it("clearing a number input sends no 0 (empty maps to omitted)", async () => {
    const api = makeApi();
    await mount(api);
    await type(q("monthlyTokens"), "");
    await click(btn("Lưu"));
    const values = api.shared.saveSettings.mock.calls[0]![0].body.values;
    expect(values.find((v: { key: string }) => v.key === "provider.budget.monthlyTokens")).toEqual({
      key: "provider.budget.monthlyTokens", value: null,
    });
  });

  it("renders 422 field errors reachable through aria-describedby", async () => {
    const api = makeApi({
      save: fail(422, "VALIDATION_FAILED", { fieldErrors: [{ path: "/values/2/value", code: "required" }] }),
    });
    await mount(api);
    await type(q("defaultModel"), "m2");
    await click(btn("Lưu"));
    const input = q("defaultModel");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    const el = document.getElementById(input.getAttribute("aria-describedby")!)!;
    expect(el.textContent).toBe("Bắt buộc nhập.");
  });

  it("saves a monthly cost with cents", async () => {
    const api = makeApi();
    await mount(api);
    q("monthlyCostUsd").focus();
    await type(q("monthlyCostUsd"), "12.34");
    expect(q("monthlyCostUsd").validity.stepMismatch).toBe(false);
    await click(btn("Lưu"));
    expect(api.shared.saveSettings).toHaveBeenCalledTimes(1);
    expect(api.shared.saveSettings.mock.calls[0]![0].body.values).toContainEqual({
      key: "provider.budget.monthlyCostUsd", value: 12.34,
    });
  });

  it("renders the 403 message and the 409 reload message", async () => {
    const api = makeApi({ save: fail(403, "FORBIDDEN") });
    await mount(api);
    await type(q("defaultModel"), "m2");
    await click(btn("Lưu"));
    expect(container.querySelector('[role="status"]')?.textContent).toBe("Cần quyền quản trị tổ chức để thay đổi provider");

    const api2 = makeApi({ save: fail(409, "CONFLICT") });
    await mount(api2);
    await type(q("defaultModel"), "m3");
    await click(btn("Lưu"));
    expect(container.querySelector('[role="status"]')?.textContent).toBe("Cài đặt đã thay đổi, đã tải lại");
  });

  it("offline: Save is disabled with the reason and saveSettings is never called", async () => {
    const api = makeApi();
    await mount(api, () => ({ allowed: false }));
    await type(q("defaultModel"), "m2");
    const save = btn("Lưu");
    expect(save.disabled).toBe(true);
    expect(document.getElementById(save.getAttribute("aria-describedby")!)?.textContent).toBe(
      "Đang ngoại tuyến, không thể lưu thay đổi.",
    );
    await click(save);
    expect(api.shared.saveSettings).not.toHaveBeenCalled();
  });

  const frame = (state: string, code?: string) => ({
    ok: true,
    statusCode: 200,
    result: {
      state,
      checkedAt: "2026-10-27T03:04:05Z",
      testedConfigHash: "a".repeat(64),
      ...(code ? { error: { code, message: "boom sk-sentinel", retryable: false, details: { httpStatus: 401 } } } : {}),
    },
  });
  const status = () => container.querySelector("#provider-test-result")!;

  it("test button calls testConnection once with the loaded hash and scope", async () => {
    const api = makeApi();
    api.shared.testConnection.mockResolvedValue(frame("READY"));
    await mount(api);
    const b = btn("Kiểm tra kết nối");
    expect(b.disabled).toBe(false);
    await click(b);
    expect(api.shared.testConnection).toHaveBeenCalledTimes(1);
    expect(api.shared.testConnection).toHaveBeenCalledWith({
      path: { scopeId: SCOPE },
      body: { configHash: "a".repeat(64), profileId: SCOPE, kind: "PROVIDER", syntheticOnly: "REQUIRED" },
    });
    expect(status().textContent).toContain("Kết nối sẵn sàng");
    expect(status().textContent).toContain("2026-10-27");
  });

  it("editing disables the button with the unsaved reason and clears the result", async () => {
    const api = makeApi();
    api.shared.testConnection.mockResolvedValue(frame("READY"));
    await mount(api);
    await click(btn("Kiểm tra kết nối"));
    await type(q("defaultModel"), "m2");
    const b = btn("Kiểm tra kết nối");
    expect(b.disabled).toBe(true);
    expect(document.getElementById(b.getAttribute("aria-describedby")!)?.textContent).toBe("Lưu thay đổi trước khi kiểm tra");
    expect(status().textContent).toBe("");
  });

  it("editing the API key clears the result even after the key input is emptied", async () => {
    const api = makeApi();
    api.shared.testConnection.mockResolvedValue(frame("READY"));
    await mount(api);
    await click(btn("Kiểm tra kết nối"));
    await type(q("apiKey"), "synthetic-key");
    const b = btn("Kiểm tra kết nối");
    expect(b.disabled).toBe(true);
    expect(document.getElementById(b.getAttribute("aria-describedby")!)?.textContent).toBe("Lưu thay đổi trước khi kiểm tra");
    expect(status().textContent).toBe("");
    await type(q("apiKey"), "");
    expect(status().textContent).toBe("");
    await click(btn("Kiểm tra kết nối"));
    expect(status().textContent).toContain("Kết nối sẵn sàng");
  });

  it("disables the busy button and hides a late result after a key edit", async () => {
    const api = makeApi();
    let resolve!: (value: ReturnType<typeof frame>) => void;
    api.shared.testConnection.mockReturnValue(new Promise<ReturnType<typeof frame>>((r) => { resolve = r; }));
    await mount(api);
    await click(btn("Kiểm tra kết nối"));
    const busy = btn("Đang kiểm tra…");
    expect(busy.disabled).toBe(true);
    await click(busy);
    expect(api.shared.testConnection).toHaveBeenCalledTimes(1);
    await type(q("apiKey"), "synthetic-key");
    await type(q("apiKey"), "");
    await act(async () => resolve(frame("READY")));
    expect(status().textContent).toBe("");
  });

  it("formats checkedAt in the display timezone and responds to preference changes", async () => {
    const api = makeApi();
    const preferences = new PreferencesStore();
    preferences.set({ ...preferences.getState(), timezoneDisplay: "UTC" });
    api.shared.testConnection.mockResolvedValue(frame("READY"));
    await mount(api, undefined, preferences);
    await click(btn("Kiểm tra kết nối"));
    expect(status().textContent).toContain("2026-10-27 03:04:05");
    await act(async () => preferences.set({ ...preferences.getState(), timezoneDisplay: "Asia/Ho_Chi_Minh" }));
    expect(status().textContent).toContain("2026-10-27 10:04:05");
  });

  it("offline disables the test button and makes no call", async () => {
    const api = makeApi();
    await mount(api, () => ({ allowed: false }));
    const b = btn("Kiểm tra kết nối");
    expect(b.disabled).toBe(true);
    expect(document.getElementById(b.getAttribute("aria-describedby")!)?.textContent).toBe(
      "Đang ngoại tuyến, không thể lưu thay đổi.",
    );
    await click(b);
    expect(api.shared.testConnection).not.toHaveBeenCalled();
  });

  it.each([
    ["PROVIDER_NOT_CONFIGURED", "Chưa cấu hình provider."],
    ["PROVIDER_CREDENTIAL_AMBIGUOUS", "Có nhiều API key khớp"],
    ["PROVIDER_AUTH_FAILED", "API key bị từ chối"],
    ["PROVIDER_MODEL_NOT_FOUND", "Không tìm thấy model"],
    ["PROVIDER_RATE_LIMITED", "thử lại sau"],
    ["PROVIDER_REJECTED", "Provider từ chối"],
    ["PROVIDER_UNREACHABLE", "thử lại sau"],
    ["SOMETHING_NEW", "Không thể kiểm tra kết nối"],
    ["constructor", "Không thể kiểm tra kết nối"],
    ["__proto__", "Không thể kiểm tra kết nối"],
  ])("FAILED %s shows fixed Vietnamese text without server message", async (code, text) => {
    const api = makeApi();
    api.shared.testConnection.mockResolvedValue(frame("FAILED", code));
    await mount(api);
    await click(btn("Kiểm tra kết nối"));
    expect(status().textContent).toContain("Kết nối thất bại");
    expect(status().textContent).toContain(text);
    expect(status().textContent).toContain("2026-10-27");
    expect(container.textContent).not.toContain("sk-sentinel");
    expect(container.textContent).not.toContain("SOMETHING_NEW");
    expect(container.textContent).not.toContain("401");
  });

  it("CAPABILITY_NOT_ENABLED shows its text and time", async () => {
    const api = makeApi();
    api.shared.testConnection.mockResolvedValue(frame("CAPABILITY_NOT_ENABLED"));
    await mount(api);
    await click(btn("Kiểm tra kết nối"));
    expect(status().textContent).toContain("Chưa hỗ trợ kiểm tra loại này");
    expect(status().textContent).toContain("2026-10-27");
  });

  it("403 shows the org-admin message and never the server text", async () => {
    const api = makeApi();
    api.shared.testConnection.mockResolvedValue(fail(403, "FORBIDDEN", { message: "sk-sentinel" }));
    await mount(api);
    await click(btn("Kiểm tra kết nối"));
    expect(status().textContent).toContain("Chỉ quản trị tổ chức được kiểm tra kết nối");
    expect(container.textContent).not.toContain("sk-sentinel");
  });

  it("409 reloads and shows the reload message", async () => {
    const api = makeApi();
    api.shared.testConnection.mockResolvedValue(fail(409, "CONFIG_HASH_MISMATCH"));
    await mount(api);
    await click(btn("Kiểm tra kết nối"));
    expect(api.shared.getSettings.mock.calls.length).toBeGreaterThan(2);
    expect(status().textContent).toContain("Cấu hình đã đổi, đã tải lại");
    await type(q("defaultModel"), "m2");
    expect(status().textContent).toBe("");
  });

  it("shows a load failure with a reload button", async () => {
    await mount(makeApi({ get: fail(500, "INTERNAL") }));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Không thể tải cài đặt provider.");
    expect(btn("Tải lại")).toBeTruthy();
  });
});

describe("app-settings registration", () => {
  const AppSettings = pageRegistry["app-settings"]!;
  const render = async (bootstrap: Record<string, unknown>, api: ReturnType<typeof makeApi>) => {
    const full = {
      shared: { ...api.shared, getEntitlements: vi.fn().mockResolvedValue(fail(500, "X")), listDevices: vi.fn().mockResolvedValue(fail(500, "X")) },
    };
    await act(async () => {
      root.render(<AppSettings {...({ api: full, bootstrap, preferences: new PreferencesStore() } as unknown as PageProps)} />);
    });
  };
  const signedIn = { authState: "SIGNED_IN", enabledMethods: [], settingsScopeIds: { user: "u", tenant: SCOPE } };

  it("renders above the license status when signed in with a tenant scope id", async () => {
    const api = makeApi();
    await render({ ...signedIn, enabledMethods: ["shared.getEntitlements"] }, api);
    const sections = [...container.querySelectorAll("section")].map((s) => s.getAttribute("aria-labelledby"));
    expect(sections.indexOf("provider-settings-title")).toBe(0);
    expect(sections).toContain("license-status-title");
    expect(api.shared.getSettings).toHaveBeenCalledWith({ path: { scopeId: SCOPE } });
  });

  it.each([
    ["signed out", { authState: "SIGNED_OUT", enabledMethods: [] }],
    ["no tenant scope", { authState: "SIGNED_IN", enabledMethods: [], settingsScopeIds: undefined }],
  ])("is absent and makes no getSettings call: %s", async (_n, bootstrap) => {
    const api = makeApi();
    await render(bootstrap, api);
    expect(container.querySelector("#provider-settings-title")).toBeNull();
    expect(api.shared.getSettings).not.toHaveBeenCalled();
  });
});
