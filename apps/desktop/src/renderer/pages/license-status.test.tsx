// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LicenseStatusController } from "./license-status-controller.js";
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
  vi.unstubAllGlobals();
});

const enabled = { enabledMethods: ["shared.getEntitlements"] };
const button = () => [...container.querySelectorAll("button")].find((b) => b.textContent === "Tải lại");
async function mount(getEntitlements: unknown, bootstrap = enabled) {
  const api = { shared: { getEntitlements } } as never;
  await act(async () => {
    root.render(
      <StrictMode>
        <LicenseStatusSection api={api} bootstrap={bootstrap} />
      </StrictMode>,
    );
  });
}

describe("LicenseStatusSection", () => {
  it("shows state, dates, modules, reasonCode and the interim note", async () => {
    await mount(vi.fn().mockResolvedValue({ result: summary }));
    const text = container.textContent ?? "";
    expect(text).toContain("Đang hiệu lực");
    expect(text).toContain(new Date(summary.exp).toLocaleString());
    expect(text).toContain(new Date(summary.checkedAt).toLocaleString());
    expect(text).toContain(Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(text).toContain("core");
    expect(text).toContain("cad-to-bim");
    expect(text).toContain("MODULE_NOT_LICENSED");
    expect(text).toContain("SEAT_LIMIT_XYZ");
    expect(text).toContain("DEC2-18");
  });

  it("hides the interim note when interim is not true", async () => {
    await mount(vi.fn().mockResolvedValue({ result: { ...summary, interim: false } }));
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

  it("app-settings page keeps the device list when the section is hidden", async () => {
    const Page = pageRegistry["app-settings"]!;
    const listDevices = vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } });
    const props = { api: { shared: { listDevices } }, bootstrap: { enabledMethods: [] } } as unknown as PageProps;
    await act(async () => root.render(<Page {...props} />));
    expect(listDevices).toHaveBeenCalled();
    expect(container.textContent).toContain("Thiết bị");
    expect(container.textContent).not.toContain("Giấy phép");
  });
});

describe("LicenseStatusController", () => {
  it("drops replies after dispose and from superseded loads", async () => {
    const pending: Array<(v: unknown) => void> = [];
    const api = { getEntitlements: vi.fn(() => new Promise((r) => pending.push(r))) } as never;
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
