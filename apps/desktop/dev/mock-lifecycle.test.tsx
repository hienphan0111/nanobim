// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.js";
import { desktopMessages } from "../src/renderer/messages.js";
import { createMockBridge } from "./mock-bridge.js";
import type { MockBridgeOptions } from "./mock-bridge.js";

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("__APP_VERSION__", "0.0.0");
  window.location.hash = "#/project-management";
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const make = (options: MockBridgeOptions = {}) => createMockBridge({ latencyMs: 0, ...options });
const mount = () =>
  act(async () => {
    root.render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
  });
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 10)); });
const alerts = (): string[] => [...container.querySelectorAll('[role="alert"]')].map((e) => e.textContent ?? "");
const button = (label: string): HTMLButtonElement => {
  const found = [...container.querySelectorAll("button")].find((b) => b.textContent === label);
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
};

describe("real App under StrictMode with the mock bridge", () => {
  it.each([
    [403, desktopMessages.projectCatalog.denied],
    [422, desktopMessages.projectCatalog.failed],
    [500, "Đã xảy ra lỗi nội bộ."],
  ] as const)("shows the localized catalog error for sticky mockError=%i", async (errorStatus, message) => {
    window.machBim = make({ errorStatus });
    await mount();
    await settle();
    expect(alerts()).toContain(message);
    expect(container.querySelectorAll("tbody tr")).toHaveLength(0);
  });

  it("loads the catalog normally without the flag", async () => {
    window.machBim = make();
    await mount();
    await settle();
    expect(alerts()).toEqual([]);
    expect(container.querySelectorAll("tbody tr")).toHaveLength(50);
    await act(async () => button(desktopMessages.projectCatalog.loadMore).click());
    await settle();
    expect(container.querySelectorAll("tbody tr")).toHaveLength(100);
  });

  it("offers Tải lại after a 422 in the catalog and loads once the flag is gone", async () => {
    const failing = make({ errorStatus: 422 });
    const healthy = make();
    let current = failing;
    const listProjects = vi.fn((...args: Parameters<typeof failing.shared.listProjects>) => current.shared.listProjects(...args));
    window.machBim = { ...failing, shared: { ...failing.shared, listProjects } };
    await mount();
    await settle();
    expect(container.querySelectorAll("tbody tr")).toHaveLength(0);
    const calls = listProjects.mock.calls.length;
    current = healthy;
    await act(async () => button(desktopMessages.projectCatalog.reload).click());
    await settle();
    expect(listProjects.mock.calls.length).toBe(calls + 1);
    expect(container.querySelectorAll("tbody tr")).toHaveLength(50);
    expect(container.textContent).not.toContain(desktopMessages.projectCatalog.reload);
  });

  it("offers Tải lại after a 422 in the issue list and loads once the flag is gone", async () => {
    const failing = make({ errorStatus: 422, errorMethod: "listIssues" });
    const healthy = make();
    let current = failing;
    const listIssues = vi.fn((...args: Parameters<typeof failing.shared.listIssues>) => current.shared.listIssues(...args));
    window.machBim = { ...failing, shared: { ...failing.shared, listIssues } };
    await mount();
    await settle();
    await act(async () => {
      [...container.querySelectorAll("tbody button")].find((b) => !(b as HTMLButtonElement).disabled && b.textContent === desktopMessages.projectCatalog.select)
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await act(async () => { window.location.hash = "#/issues"; window.dispatchEvent(new HashChangeEvent("hashchange")); });
    await settle();
    expect(listIssues).toHaveBeenCalled();
    const label = desktopMessages.issueList.reload;
    const calls = listIssues.mock.calls.length;
    current = healthy;
    await act(async () => button(label).click());
    await settle();
    expect(listIssues.mock.calls.length).toBe(calls + 1);
    expect(container.textContent).not.toContain(label);
    expect(container.querySelectorAll("tbody tr").length).toBeGreaterThan(0);
  });
});
