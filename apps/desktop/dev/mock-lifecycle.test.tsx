// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.js";
import { desktopMessages } from "../src/renderer/messages.js";
import { createMockBridge } from "./mock-bridge.js";
import type { MockBridgeOptions } from "./mock-bridge.js";
import { readMockErrorOptions } from "./mock-url.js";

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("__APP_VERSION__", "0.0.0");
  window.history.replaceState(null, "", "/#/project-management");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

const make = (options: MockBridgeOptions = {}) => createMockBridge({ latencyMs: 0, readErrorOptions: readMockErrorOptions, ...options });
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
    window.history.replaceState(null, "", `/?mockError=${errorStatus}#/project-management`);
    window.machBim = make();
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
    window.history.replaceState(null, "", "/?mockError=422#/project-management");
    const bridge = make();
    const listProjects = vi.spyOn(bridge.shared, "listProjects");
    window.machBim = bridge;
    await mount();
    await settle();
    expect(container.querySelectorAll("tbody tr")).toHaveLength(0);
    const calls = listProjects.mock.calls.length;
    window.history.replaceState(null, "", "/#/project-management");
    await act(async () => button(desktopMessages.projectCatalog.reload).click());
    await settle();
    expect(listProjects.mock.calls.length).toBe(calls + 1);
    expect(container.querySelectorAll("tbody tr")).toHaveLength(50);
    expect(container.textContent).not.toContain(desktopMessages.projectCatalog.reload);
  });

  it("offers Tải lại after a 422 in the issue list and loads once the flag is gone", async () => {
    window.history.replaceState(null, "", "/?mockError=422&mockErrorMethod=listIssues#/project-management");
    const bridge = make();
    const listIssues = vi.spyOn(bridge.shared, "listIssues");
    window.machBim = bridge;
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
    window.history.replaceState(null, "", "/#/issues");
    await act(async () => button(label).click());
    await settle();
    expect(listIssues.mock.calls.length).toBe(calls + 1);
    expect(container.textContent).not.toContain(label);
    expect(container.querySelectorAll("tbody tr").length).toBeGreaterThan(0);
  });
});
