// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppearanceSettingsSection } from "./appearance-settings.js";
import { pageRegistry, type PageProps } from "./registry.js";
import { PreferencesStore } from "../preferences-store.js";
import type { AppearanceSettingsApi } from "./appearance-settings-controller.js";
import type { OfflineDecision } from "../network-status.js";

const SCOPE = "00000000-0000-4000-8000-000000000201";
const settings = (over: Record<string, string | number | boolean> = {}) => ({
  scopeId: SCOPE,
  revision: 2,
  effectiveHash: "a".repeat(64),
  values: Object.entries({ "ui.density": "COMFORTABLE", "ui.theme": "light", "ui.language": "vi", ...over }).map(
    ([key, value]) => ({ key, value, origin: "USER" }),
  ),
  credentialRefs: [],
});
const okGet = (result = settings()) => ({ ok: true, statusCode: 200, result, etag: 'W/"e1"' });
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
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.density;
});

function makeApi(over: { get?: unknown; save?: unknown } = {}) {
  return {
    shared: {
      getSettings: vi.fn().mockResolvedValue(over.get ?? okGet()),
      saveSettings: vi.fn().mockResolvedValue(over.save ?? { ok: true, statusCode: 200, result: settings(), etag: 'W/"e2"' }),
    },
  };
}
const section = (api: ReturnType<typeof makeApi>, offlineDecision?: OfflineDecision) => (
  <AppearanceSettingsSection
    api={api as unknown as AppearanceSettingsApi}
    scopeId={SCOPE}
    preferences={new PreferencesStore()}
    offlineDecision={offlineDecision}
  />
);
async function mount(api: ReturnType<typeof makeApi>, offlineDecision?: OfflineDecision) {
  await act(async () => root.render(section(api, offlineDecision)));
}
const btn = (text: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === text)!;
function label(text: string): HTMLInputElement | HTMLSelectElement {
  const l = [...container.querySelectorAll("label")].find((x) => x.textContent === text);
  const legend = [...container.querySelectorAll("legend")].find((x) => x.textContent === text);
  let el = legend?.parentElement?.querySelector("input:checked");
  if (l) el = l.htmlFor ? container.querySelector(`#${l.htmlFor}`) : l.querySelector("input");
  if (!el) throw new Error(`No control labelled ${text}`);
  return el as HTMLInputElement;
}
const click = async (el: HTMLElement) => {
  await act(async () => el.click());
};
const choose = async (el: HTMLInputElement | HTMLSelectElement, value: string) => {
  await act(async () => {
    if (el instanceof HTMLInputElement && el.type === "radio") {
      const radio = [...container.querySelectorAll<HTMLInputElement>(`input[name="${el.name}"]`)].find((input) => input.value === value);
      if (!radio) throw new Error(`No radio option ${value}`);
      radio.click();
      return;
    }
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
};

describe("AppearanceSettingsSection", () => {
  it("renders labelled controls; density radios sit in a fieldset with a legend; timezone defaults", async () => {
    await mount(makeApi());
    const fs = container.querySelector("fieldset")!;
    expect(fs.querySelector("legend")?.textContent).toBe("Mật độ hiển thị");
    expect(fs.contains(label("Thoải mái"))).toBe(true);
    expect(fs.contains(label("Gọn"))).toBe(true);
    expect((label("Thoải mái") as HTMLInputElement).checked).toBe(true);
    expect(label("Chủ đề").value).toBe("light");
    expect(label("Ngôn ngữ").value).toBe("vi");
    const tz = label("Múi giờ hiển thị") as HTMLSelectElement;
    expect(tz.value).toBe("Asia/Ho_Chi_Minh");
    const listed = [...tz.options].map((o) => o.value);
    for (const z of Intl.supportedValuesOf("timeZone")) expect(listed).toContain(z);
  });

  it("shows a saved timezone missing from the platform list", async () => {
    await mount(makeApi({ get: okGet(settings({ "ui.timezoneDisplay": "UTC" })) }));
    const tz = label("Múi giờ hiển thị") as HTMLSelectElement;
    expect(tz.value).toBe("UTC");
  });

  it("previews density before save, reverts, and restores on unmount while dirty", async () => {
    await mount(makeApi());
    const html = document.documentElement;
    expect(html.dataset.density).toBe("comfortable");
    await click(label("Gọn"));
    expect(html.dataset.density).toBe("compact");
    await click(btn("Hoàn tác"));
    expect(html.dataset.density).toBe("comfortable");
    await click(label("Gọn"));
    await act(async () => root.render(<div />));
    expect(html.dataset.density).toBe("comfortable");
  });

  it("Save and Revert follow dirtiness", async () => {
    const api = makeApi();
    await mount(api);
    expect(btn("Lưu").disabled).toBe(true);
    expect(btn("Hoàn tác").disabled).toBe(true);
    await choose(label("Chủ đề"), "dark");
    expect(btn("Lưu").disabled).toBe(false);
    expect(btn("Hoàn tác").disabled).toBe(false);
    await click(btn("Lưu"));
    expect(api.shared.saveSettings).toHaveBeenCalledTimes(1);
    expect(btn("Lưu").disabled).toBe(true);
  });

  it("blocks Save with the offline message when the decision disallows ISSUE_MUTATION", async () => {
    const api = makeApi();
    const decision = vi.fn(() => ({ allowed: false })) as unknown as OfflineDecision;
    await mount(api, decision);
    await choose(label("Chủ đề"), "dark");
    expect(btn("Lưu").disabled).toBe(true);
    expect(container.textContent).toContain("Đang ngoại tuyến, không thể lưu thay đổi.");
    expect(decision).toHaveBeenCalledWith("ISSUE_MUTATION");
    expect(api.shared.saveSettings).not.toHaveBeenCalled();
  });

  it("English is disabled with a described reason", async () => {
    await mount(makeApi());
    const en = [...(label("Ngôn ngữ") as HTMLSelectElement).options].find((o) => o.value === "en")!;
    expect(en.disabled).toBe(true);
    expect(document.getElementById(en.getAttribute("aria-describedby")!)?.textContent).toBe("Chưa có bản tiếng Anh");
  });

  it("maps a 422 on ui.theme to aria-invalid and aria-describedby", async () => {
    const api = makeApi({
      save: fail(422, "VALIDATION_FAILED", { fieldErrors: [{ path: "/values/1/value", code: "invalidEnum" }] }),
    });
    await mount(api);
    await choose(label("Chủ đề"), "dark");
    await click(btn("Lưu"));
    const theme = label("Chủ đề");
    expect(theme.getAttribute("aria-invalid")).toBe("true");
    const err = document.getElementById(theme.getAttribute("aria-describedby")!)!;
    expect(err.textContent).toBe("Giá trị không hợp lệ.");
    expect(err.getAttribute("role")).toBe("alert");
  });

  it("links a 422 on ui.density to the density radios", async () => {
    const api = makeApi({
      save: fail(422, "VALIDATION_FAILED", { fieldErrors: [{ path: "/values/0/value", code: "invalidEnum" }] }),
    });
    await mount(api);
    await click(label("Gọn"));
    await click(btn("Lưu"));
    for (const radio of [label("Thoải mái"), label("Gọn")]) {
      expect(radio.getAttribute("aria-invalid")).toBe("true");
      expect(document.getElementById(radio.getAttribute("aria-describedby")!)?.textContent).toBe("Giá trị không hợp lệ.");
    }
  });

  it("shows the reloaded notice in role=status after a 409", async () => {
    const api = makeApi({ save: fail(409, "CONFLICT") });
    await mount(api);
    await choose(label("Chủ đề"), "dark");
    await click(btn("Lưu"));
    expect(container.querySelector('[role="status"]')?.textContent).toBe("Cài đặt đã thay đổi, đã tải lại");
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
  const USER = "00000000-0000-4000-8000-000000000999";

  it("renders directly after the Provider section", async () => {
    await render({ authState: "SIGNED_IN", enabledMethods: [], settingsScopeIds: { user: USER, tenant: SCOPE } }, makeApi());
    const ids = [...container.querySelectorAll("section")].map((s) => s.getAttribute("aria-labelledby"));
    expect(ids.indexOf("appearance-settings-title")).toBe(ids.indexOf("provider-settings-title") + 1);
  });

  it.each([
    ["signed out", { authState: "SIGNED_OUT", enabledMethods: [] }],
    ["no user scope", { authState: "SIGNED_IN", enabledMethods: [], settingsScopeIds: { tenant: SCOPE } }],
  ])("is absent: %s", async (_n, bootstrap) => {
    await render(bootstrap, makeApi());
    expect(container.querySelector("#appearance-settings-title")).toBeNull();
  });
});
