// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBridgeApi } from "@mach-bim/desktop-preload";
import { CurrentProjectStore } from "../current-project.js";
import { PreferencesStore } from "../preferences-store.js";
import { desktopMessages } from "../messages.js";
import { ProjectCatalogPage } from "./project-catalog.js";
import { fakeEvents } from "../project-events.test-helpers.js";
import { projectCreateMessages as m } from "./project-create-messages.js";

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

describe("project catalog reload", () => {
  it("locks submitted fields until success, clears the form and reloads page one without changing selection", async () => {
    const listProjects = vi.fn().mockResolvedValue({ result: { items: [], nextCursor: "page-two" } });
    let release!: (value: unknown) => void;
    const createProject = vi.fn().mockReturnValue(new Promise((resolve) => { release = resolve; }));
    const baseApi = createBridgeApi({ invoke: vi.fn() }, { rendererSessionId: "00000000-0000-4000-8000-000000000001" });
    const api = { ...baseApi, shared: { ...baseApi.shared, listProjects, createProject } };
    const project = new CurrentProjectStore();
    project.select({ projectId: "existing", code: "OLD", name: "Existing", timezone: "UTC" });
    const selection = project.getState();
    await act(async () => root.render(
      <StrictMode>
        <ProjectCatalogPage events={fakeEvents()} api={api} project={project} preferences={new PreferencesStore()} bootstrap={{
          bridgeVersion: 1, specVersion: "2.2", rendererSessionId: "00000000-0000-4000-8000-000000000001",
          authState: "SIGNED_IN", userId: "00000000-0000-4000-8000-000000000002",
          agentState: "OFFLINE", agentBuildHash: null, enabledMethods: ["shared.listProjects", "shared.createProject"],
        }} />
      </StrictMode>,
    ));
    const button = (label: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === label)!;
    await act(async () => button(desktopMessages.projectCatalog.loadMore).click());
    expect(listProjects.mock.lastCall?.[0].query.cursor).toBe("page-two");
    await act(async () => button(m.open).click());
    const form = container.querySelector<HTMLFormElement>("form[aria-label]")!;
    const inputs = form.querySelectorAll("input");
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    for (const [input, value] of [[inputs.item(0), "P-001"], [inputs.item(1), "New project"]] as const) {
      await act(async () => {
        setter.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    const calls = listProjects.mock.calls.length;
    await act(async () => form.requestSubmit());
    expect(createProject).toHaveBeenCalledTimes(1);
    for (const field of form.querySelectorAll("input, select")) expect(field.matches(":disabled")).toBe(true);
    expect(button(m.submitting).disabled).toBe(true);
    await act(async () => release({ result: {} }));
    expect(inputs.item(0).value).toBe("");
    expect(inputs.item(1).value).toBe("");
    for (const field of form.querySelectorAll("input, select")) expect(field.matches(":disabled")).toBe(false);
    expect(listProjects).toHaveBeenCalledTimes(calls + 1);
    expect(listProjects.mock.lastCall?.[0].query.cursor).toBeUndefined();
    expect(project.getState()).toBe(selection);
  });

  it("shows Tải lại after a 422 and reload() reissues the request", async () => {
    const listProjects = vi.fn();
    listProjects.mockResolvedValue({ statusCode: 422, error: { code: "UNPROCESSABLE_ENTITY" } });
    const api = { shared: { listProjects } };
    await act(async () => {
      root.render(
        <StrictMode>
          <ProjectCatalogPage events={fakeEvents()} api={api as never} bootstrap={{ userId: null, enabledMethods: ["shared.listProjects"] } as never} project={new CurrentProjectStore()} preferences={new PreferencesStore()} />
        </StrictMode>,
      );
    });
    const find = () => [...container.querySelectorAll("button")].find((b) => b.textContent === "Tải lại");
    expect(find()).toBeDefined();
    const calls = listProjects.mock.calls.length;
    listProjects.mockResolvedValue({
      result: { items: [{ id: "p1", code: "C1", name: "Recovered", mode: "DESIGN", archived: false, timezone: "UTC" }], nextCursor: null },
    });
    await act(async () => find()?.click());
    expect(listProjects.mock.calls.length).toBe(calls + 1);
    expect(container.textContent).toContain("Recovered");
    expect(find()).toBeUndefined();
  });
});
