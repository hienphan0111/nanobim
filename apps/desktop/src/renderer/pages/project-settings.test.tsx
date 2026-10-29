// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CurrentProjectStore } from "../current-project.js";
import { PreferencesStore } from "../preferences-store.js";
import { fakeEvents } from "../project-events.test-helpers.js";
import { ProjectSettingsPage } from "./project-settings.js";
import type { PageProps } from "./registry.js";

const P = "11111111-1111-4111-8111-111111111111";
const version = (over: Record<string, unknown> = {}) => ({
  id: "v1", projectId: P, sequence: 1, effectiveHash: "abcdefghijklmnopqrstuvwxyz", state: "APPROVED",
  values: [
    { key: "rounding.length.decimals", value: 2, origin: "TENANT_DEFAULT" },
    { key: "rounding.area.decimals", value: 3, origin: "PROJECT_OVERRIDE" },
    { key: "rounding.volume.decimals", value: 3, origin: "TENANT_DEFAULT" },
    { key: "rounding.mode", value: "HALF_UP", origin: "TENANT_DEFAULT" },
    { key: "future.key", value: "x", origin: "TENANT_DEFAULT" },
  ],
  ...over,
});
const okGet = (result: unknown = version()) => ({ ok: true, statusCode: 200, result, etag: 'W/"e1"' });
const fail = (statusCode: number, code: string, extra: Record<string, unknown> = {}) => ({
  ok: false, statusCode, error: { code, message: code, retryable: false, ...extra },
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
  vi.unstubAllGlobals();
});

function setup(over: { publish?: unknown; selected?: boolean; offline?: boolean } = {}) {
  const getConfigVersion = vi.fn().mockResolvedValue(okGet());
  const publishProjectConfig = vi.fn().mockResolvedValue(over.publish ?? { ok: true, statusCode: 201, result: version({ id: "v2", sequence: 2 }), etag: 'W/"e2"' });
  const listBasisVersions = vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } });
  const api = { shared: { getConfigVersion, publishProjectConfig, listBasisVersions } } as unknown as PageProps["api"];
  const project = new CurrentProjectStore();
  if (over.selected !== false) project.select({ projectId: P, code: "P", name: "P", timezone: "UTC" });
  const bootstrap = { authState: "SIGNED_IN" } as PageProps["bootstrap"];
  const mount = (offline = over.offline) => act(async () => {
    const offlineDecision: PageProps["offlineDecision"] = offline ? () => ({ allowed: false, reason: "OFFLINE" }) : undefined;
    root.render(<ProjectSettingsPage api={api} events={fakeEvents()} bootstrap={bootstrap} project={project} preferences={new PreferencesStore()} offlineDecision={offlineDecision} />);
  });
  return { getConfigVersion, publishProjectConfig, project, mount };
}

const input = (id: string) => document.getElementById(`config-${id}`) as HTMLInputElement;
const submit = () => container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
const status = () => container.querySelector('[role="status"]')!.textContent;
const text = () => container.textContent ?? "";
async function type(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const reasonBox = () => container.querySelector<HTMLTextAreaElement>("#config-reason")!;
const click = (el: Element) => act(async () => { el.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
async function edit() {
  await type(input("rounding.length.decimals"), "4");
  await type(reasonBox(), "vì sao");
}

describe("ProjectSettingsPage", () => {
  it("shows the hint and makes no call without a project", async () => {
    const s = setup({ selected: false });
    await s.mount();
    expect(text()).toContain("Chọn dự án");
    expect(s.getConfigVersion).not.toHaveBeenCalled();
  });

  it("lists values, origins, sequence and a 12 char hash prefix with the full hash in title", async () => {
    await setup().mount();
    expect(text()).toContain("Cấu hình hiệu lực");
    expect(text()).toContain("Căn cứ dự án");
    expect(text()).toContain("Số lẻ chiều dài");
    expect(text()).toContain("ghi đè dự án");
    expect(text()).toContain("mặc định tổ chức");
    const hash = container.querySelector("[title]")!;
    expect(hash.textContent).toBe("abcdefghijkl");
    expect(hash.getAttribute("title")).toBe("abcdefghijklmnopqrstuvwxyz");
  });

  it("renders an unknown key read-only with no control", async () => {
    await setup().mount();
    expect(text()).toContain("future.key");
    expect(container.querySelector("#config-future\\.key")).toBeNull();
  });

  it("enables submit after an edit and reason, and publishes once; 201 shows the new sequence and clears the form", async () => {
    const s = setup();
    await s.mount();
    expect(submit().disabled).toBe(true);
    await edit();
    expect(submit().disabled).toBe(false);
    await click(submit());
    expect(s.publishProjectConfig).toHaveBeenCalledTimes(1);
    expect(text()).toContain("Phiên bản: 2");
    expect(status()).toContain("2");
    expect(reasonBox().value).toBe("");
    expect(input("rounding.length.decimals").value).toBe("2");
    expect(submit().disabled).toBe(true);
  });

  it("on 409 stale shows the message, reloads and keeps the edit", async () => {
    const s = setup({ publish: fail(409, "PRECONDITION_FAILED_STALE") });
    await s.mount();
    await edit();
    s.getConfigVersion.mockResolvedValue(okGet(version({ id: "v3", sequence: 3 })));
    await click(submit());
    expect(status()).toBe("cấu hình đã có phiên bản mới");
    expect(text()).toContain("Phiên bản: 3");
    expect(s.getConfigVersion).toHaveBeenCalledTimes(2);
    expect(input("rounding.length.decimals").value).toBe("4");
  });

  it("clears the previous success when editing and announces a subsequent pending save", async () => {
    const s = setup();
    await s.mount();
    await edit();
    await click(submit());
    expect(status()).toBe("Đã lưu cấu hình, phiên bản 2");

    let resolve!: (value: unknown) => void;
    s.publishProjectConfig.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    await edit();
    expect(status()).not.toContain("Đã lưu");
    await click(submit());
    expect(status()).toBe("Đang lưu…");
    expect(submit().disabled).toBe(true);
    await act(async () => resolve(fail(503, "INTERNAL")));
    expect(status()).toBe("Không thể lưu cấu hình, vui lòng thử lại.");
    await type(reasonBox(), "thử lại");
    expect(status()).not.toContain("Đã lưu");

    s.publishProjectConfig.mockResolvedValueOnce({
      ok: true, statusCode: 201, result: version({ id: "v3", sequence: 3 }), etag: 'W/"e3"',
    });
    await click(submit());
    expect(status()).toBe("Đã lưu cấu hình, phiên bản 3");
  });

  it("announces a 422 field error politely and links it through aria-describedby", async () => {
    const s = setup({ publish: fail(422, "VALIDATION_FAILED", { fieldErrors: [{ path: "/values/0/value" }] }) });
    await s.mount();
    await edit();
    await click(submit());
    const el = input("rounding.length.decimals");
    const id = el.getAttribute("aria-describedby")!;
    expect(document.getElementById(id)!.textContent).toBe("Giá trị không hợp lệ.");
    expect(status()).toContain("Giá trị không hợp lệ.");
    expect(container.querySelector('[role="status"]')!.getAttribute("aria-live")).toBe("polite");
  });

  it("disables the button while offline", async () => {
    const s = setup({ offline: true });
    await s.mount();
    await edit();
    expect(submit().disabled).toBe(true);
    expect(status()).toContain("ngoại tuyến");
  });

  it("preserves edits and re-enables publishing after reconnecting without reloading", async () => {
    const s = setup();
    await s.mount();
    await edit();
    await s.mount(true);
    expect(submit().disabled).toBe(true);
    await act(async () => {
      container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(s.publishProjectConfig).not.toHaveBeenCalled();
    await s.mount(false);
    expect(submit().disabled).toBe(false);
    expect(input("rounding.length.decimals").value).toBe("4");
    expect(reasonBox().value).toBe("vì sao");
    expect(s.getConfigVersion).toHaveBeenCalledTimes(1);
    await click(submit());
    expect(s.publishProjectConfig).toHaveBeenCalledTimes(1);
  });
});
