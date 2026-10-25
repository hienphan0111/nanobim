// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBridgeApi } from "@mach-bim/desktop-preload";
import { formatInZone } from "../format-time.js";
import { CurrentProjectStore } from "../current-project.js";
import { PreferencesStore } from "../preferences-store.js";
import { fakeEvents } from "../project-events.test-helpers.js";
import { LicenseStatusController, type LicenseStatusApi } from "./license-status-controller.js";
import { LicenseStatusSection } from "./license-status.js";
import example from "../../../../../docs/prd/contracts/examples/entitlement-summary.json";
import { pageRegistry, type PageProps } from "./registry.js";

const summary = {
  ...example,
  modules: [...example.modules, { moduleId: "quantities", enabled: false, reasonCode: "SEAT_LIMIT_XYZ" }],
};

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

const enabled = { enabledMethods: ["shared.getEntitlements"] };
const button = () => [...container.querySelectorAll("button")].find((b) => b.textContent === "Tải lại");
async function mount(getEntitlements: LicenseStatusApi["getEntitlements"], bootstrap = enabled, preferences = new PreferencesStore()) {
  const api = { shared: { getEntitlements } };
  await act(async () => {
    root.render(
      <StrictMode>
        <LicenseStatusSection api={api} bootstrap={bootstrap} preferences={preferences} />
      </StrictMode>,
    );
  });
}

describe("LicenseStatusSection", () => {
  it("shows state, dates, modules, reasonCode and the interim note", async () => {
    await mount(vi.fn().mockResolvedValue({ result: summary }));
    const text = container.textContent ?? "";
    expect(text).toContain("Đang hiệu lực");
    expect(text).toContain(formatInZone(summary.exp, "Asia/Ho_Chi_Minh"));
    expect(text).toContain(formatInZone(summary.checkedAt, "Asia/Ho_Chi_Minh"));
    expect(text).toContain("Asia/Ho_Chi_Minh");
    expect(text).toContain("core");
    expect(text).toContain("cad-to-bim");
    expect(text).toContain("quantities");
    expect(text).toContain("Đã bật");
    expect(text).toContain("Đã tắt");
    expect(text).toContain("MODULE_NOT_LICENSED");
    expect(text).toContain("SEAT_LIMIT_XYZ");
    expect(text).toContain("DEC2-18");
  });

  it("uses the preference zone and re-renders when it changes", async () => {
    const preferences = new PreferencesStore();
    await mount(vi.fn().mockResolvedValue({ result: summary }), enabled, preferences);
    await act(async () => preferences.set({ ...preferences.getState(), timezoneDisplay: "Asia/Tokyo" }));
    const text = container.textContent ?? "";
    expect(text).toContain(formatInZone(summary.exp, "Asia/Tokyo"));
    expect(text).toContain(formatInZone(summary.checkedAt, "Asia/Tokyo"));
    expect(text).toContain("Asia/Tokyo");
    expect(text).not.toContain(Intl.DateTimeFormat().resolvedOptions().timeZone === "Asia/Tokyo" ? "\u0000" : Intl.DateTimeFormat().resolvedOptions().timeZone);
  });

  it("rejects interim false under the current schema and hides the note", async () => {
    await mount(vi.fn().mockResolvedValue({ result: { ...summary, interim: false } }));
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(container.textContent).not.toContain("core");
    expect(container.textContent).not.toContain("DEC2-18");
  });

  it.each([{ error: { code: "403" } }, { error: { code: "INTERNAL" } }])("shows alert and reloads once on %j", async (frame) => {
    const fn = vi.fn().mockResolvedValue(frame);
    await mount(fn);
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    const calls = fn.mock.calls.length;
    await act(async () => button()?.click());
    expect(fn).toHaveBeenCalledTimes(calls + 1);
  });

  it("renders the error state and never the token for an invalid result", async () => {
    await mount(vi.fn().mockResolvedValue({ result: { ...summary, licenseToken: "SENTINEL-TOKEN" } }));
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(container.innerHTML).not.toContain("SENTINEL-TOKEN");
    expect(container.textContent).not.toContain("core");
  });

  it("makes no call and renders nothing without the enabled method", async () => {
    const fn = vi.fn();
    await mount(fn, { enabledMethods: [] });
    expect(fn).not.toHaveBeenCalled();
    expect(container.innerHTML).toBe("");
  });

  it.each(["unmount", "capability removal"])("disposes the controller on %s and ignores a late reply", async (action) => {
    const dispose = vi.spyOn(LicenseStatusController.prototype, "dispose");
    let resolve!: (value: unknown) => void;
    const getEntitlements = vi.fn().mockReturnValue(new Promise((r) => { resolve = r; }));
    await mount(getEntitlements);
    dispose.mockClear();
    const calls = getEntitlements.mock.calls.length;
    if (action === "unmount") {
      await act(async () => root.render(null));
    } else {
      await mount(getEntitlements, { enabledMethods: [] });
    }
    expect(dispose).toHaveBeenCalledTimes(1);
    const controller = dispose.mock.contexts[0];
    if (!(controller instanceof LicenseStatusController)) throw new Error("Missing disposed controller");
    const state = controller.getState();
    await act(async () => resolve({ result: summary }));
    expect(controller.getState()).toBe(state);
    expect(container.innerHTML).toBe("");
    expect(getEntitlements).toHaveBeenCalledTimes(calls);
  });

  it("app-settings page keeps the device list when the section is hidden", async () => {
    const Page = pageRegistry["app-settings"]!;
    const listDevices = vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } });
    const baseApi = createBridgeApi({ invoke: vi.fn() }, { rendererSessionId: "00000000-0000-4000-8000-000000000001" });
    const props: PageProps = {
      api: { ...baseApi, shared: { ...baseApi.shared, listDevices } },
      bootstrap: {
        bridgeVersion: 1, specVersion: "2.2", rendererSessionId: "00000000-0000-4000-8000-000000000001",
        authState: "SIGNED_OUT", userId: null, agentState: "OFFLINE", enabledMethods: [],
      },
      events: fakeEvents(),
      project: new CurrentProjectStore(),
      preferences: new PreferencesStore(),
    };
    await act(async () => root.render(<Page {...props} />));
    expect(listDevices).toHaveBeenCalled();
    expect(container.textContent).toContain("Thiết bị");
    expect(container.textContent).not.toContain("Giấy phép");
  });
});

describe("LicenseStatusController", () => {
  it("drops replies after dispose and from superseded loads", async () => {
    const pending: Array<(v: unknown) => void> = [];
    const api: LicenseStatusApi = { getEntitlements: vi.fn().mockImplementation(() => new Promise((r) => pending.push(r))) };
    const c = new LicenseStatusController(api);
    const first = c.load();
    const second = c.load();
    pending[1]!({ result: summary });
    pending[0]!({ result: { ...summary, state: "EXPIRED" } });
    await Promise.all([first, second]);
    expect(c.getState().entitlements?.state).toBe("ACTIVE");
    const d = new LicenseStatusController(api);
    const p = d.load();
    const before = d.getState();
    d.dispose();
    pending[2]!({ result: summary });
    await p;
    expect(d.getState()).toBe(before);
  });
});

describe("LicenseStatusController bootstrap refresh", () => {
  it("calls onLoaded after a successful load only", async () => {
    const onLoaded = vi.fn();
    const get = vi.fn().mockResolvedValueOnce({ result: summary }).mockResolvedValueOnce({ error: { code: "X", message: "m" } });
    const c = new LicenseStatusController({ getEntitlements: get } as LicenseStatusApi, onLoaded);
    await c.load();
    expect(onLoaded).toHaveBeenCalledTimes(1);
    await c.load();
    expect(onLoaded).toHaveBeenCalledTimes(1);
  });
});
