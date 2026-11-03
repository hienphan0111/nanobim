// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBridgeApi, type BridgeApi, type BridgeResponse } from "@mach-bim/desktop-preload";
import { CurrentProjectStore } from "../current-project.js";
import { PreferencesStore } from "../preferences-store.js";
import { desktopMessages } from "../messages.js";
import { ProjectCatalogPage } from "./project-catalog.js";
import type { PageProps } from "./registry.js";
import type { ProjectDto } from "./project-detail-controller.js";
import { projectDetailMessages as m } from "./project-detail-messages.js";
import { fakeEvents } from "../project-events.test-helpers.js";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const t = desktopMessages.projectCatalog;
const full = (id: string, over: Partial<ProjectDto> = {}): ProjectDto => ({
  id, code: id === A ? "A-1" : "B-1", name: id === A ? "Alpha" : "Beta", ownerId: "u1", mode: "DESIGN", timezone: "UTC",
  archived: false, revision: 1, settingsScopeId: "s", ...over,
});
const ok = (result: ProjectDto, etag = 'W/"e1"'): BridgeResponse<"shared.getProject"> => ({
  bridgeVersion: 1, requestId: A, rendererSessionId: ID, method: "shared.getProject",
  ok: true, statusCode: 200, result, etag,
});
const deferred = () => {
  let resolve!: (v: BridgeResponse<"shared.getProject">) => void;
  const promise = new Promise<BridgeResponse<"shared.getProject">>((r) => { resolve = r; });
  return { promise, resolve };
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

const ID = "00000000-0000-4000-8000-000000000001";
async function setup(shared: Partial<BridgeApi["shared"]> = {}, current?: string, authState: PageProps["bootstrap"]["authState"] = "SIGNED_IN") {
  const listProjects = vi.fn().mockResolvedValue({
    result: { items: [full(A), full(B, { archived: true })].map((p) => ({ ...p })), nextCursor: null },
  });
  const base = createBridgeApi({ invoke: vi.fn() }, { rendererSessionId: ID });
  const api = {
    ...base,
    shared: {
      ...base.shared,
      listProjects,
      getProject: vi.fn(async ({ path }: { path: { projectId: string } }) => ok(full(path.projectId))),
      updateProject: vi.fn().mockResolvedValue(ok(full(A, { name: "Alpha 2" }), 'W/"e2"')),
      archiveProject: vi.fn().mockResolvedValue(ok(full(A, { archived: true }), 'W/"e3"')),
      ...shared,
    },
  };
  const project = new CurrentProjectStore();
  if (current) project.select({ projectId: current, code: "A-1", name: "Alpha", timezone: "UTC" });
  const bootstrap = (state: PageProps["bootstrap"]["authState"]): PageProps["bootstrap"] => ({
    bridgeVersion: 1, specVersion: "2.2", rendererSessionId: ID, authState: state, userId: ID,
    agentState: "OFFLINE", agentBuildHash: null, enabledMethods: ["shared.listProjects"],
  });
  const view = (state: PageProps["bootstrap"]["authState"]) => (
    <ProjectCatalogPage events={fakeEvents()} api={api} project={project} preferences={new PreferencesStore()} bootstrap={bootstrap(state)} />
  );
  await act(async () => root.render(view(authState)));
  return { api, project, rerender: (state: PageProps["bootstrap"]["authState"]) => act(async () => root.render(view(state))) };
}
const buttons = (label: string) => [...container.querySelectorAll("button")].filter((b) => b.textContent === label);
const status = () => container.querySelector("section section [role=status]")!.textContent;

describe("project catalog details panel", () => {
  it("opens for a row, loads once, focuses the heading and keeps the current project", async () => {
    const { api, project } = await setup();
    const before = project.getState();
    await act(async () => buttons(t.details)[0]!.click());
    expect(api.shared.getProject).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.shared.getProject).mock.calls[0]?.[0]).toEqual({ path: { projectId: A } });
    expect(document.activeElement?.textContent).toBe("A-1 Alpha");
    expect(project.getState()).toBe(before);
    await act(async () => buttons(t.details)[0]!.click());
    expect(api.shared.getProject).toHaveBeenCalledTimes(1);
  });

  it("archived rows can open details, read-only", async () => {
    await setup({
      getProject: vi.fn(async ({ path }: { path: { projectId: string } }) => ok(full(path.projectId, { archived: path.projectId === B }))),
    });
    const open = buttons(t.details)[1]!;
    expect(open.disabled).toBe(false);
    await act(async () => open.click());
    expect(container.querySelector("section section")?.textContent).toContain(m.archivedBadge);
    expect(buttons(m.archiveTitle)[0]!.disabled).toBe(true);
  });

  it("opening row B drops A's late reply", async () => {
    const late = deferred();
    const { api } = await setup({
      getProject: vi.fn(async ({ path }: { path: { projectId: string } }) => (path.projectId === A ? late.promise : ok(full(B)))),
    });
    await act(async () => buttons(t.details)[0]!.click());
    await act(async () => buttons(t.details)[1]!.click());
    await act(async () => late.resolve(ok(full(A, { name: "LATE-A" }))));
    expect(api.shared.getProject).toHaveBeenCalledTimes(2);
    expect(container.textContent).not.toContain("LATE-A");
    expect(container.querySelector("section section h3")?.textContent).toBe("B-1 Beta");
  });

  it("saving patches the row without reloading and updates the current project", async () => {
    const { api, project } = await setup({}, A);
    await act(async () => buttons(t.details)[0]!.click());
    const name = [...container.querySelectorAll("label")].find((l) => l.textContent?.startsWith(m.fieldName))!.querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "Alpha 2");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const calls = vi.mocked(api.shared.listProjects).mock.calls.length;
    await act(async () => buttons(m.save)[0]!.click());
    expect(container.querySelector("tbody")?.textContent).toContain("Alpha 2");
    expect(api.shared.listProjects).toHaveBeenCalledTimes(calls);
    expect(project.getState()).toEqual({ projectId: A, code: "A-1", name: "Alpha 2", timezone: "UTC" });
  });

  it("archiving marks the row and clears the current project", async () => {
    const { project } = await setup({}, A);
    await act(async () => buttons(t.details)[0]!.click());
    await act(async () => buttons(m.archiveTitle)[0]!.click());
    const reason = container.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(reason, "xong");
      reason.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => buttons(m.confirmArchive)[0]!.click());
    expect(container.querySelector("tbody tr")?.textContent).toContain(t.archivedLabel);
    expect(project.getState()).toBeNull();
    expect(status()).toBe(m.archivedDone);
  });

  it.each(["switch", "close", "sign-out", "unmount"])("drops a late update after %s", async (action) => {
    const late = deferred();
    const { api, project, rerender } = await setup({ updateProject: vi.fn().mockReturnValue(late.promise) }, A);
    await act(async () => buttons(t.details)[0]!.click());
    const name = [...container.querySelectorAll("label")].find((l) => l.textContent?.startsWith(m.fieldName))!.querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "LATE-A");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => buttons(m.save)[0]!.click());
    expect(api.shared.updateProject).toHaveBeenCalledTimes(1);
    if (action === "switch") await act(async () => buttons(t.details)[1]!.click());
    else if (action === "close") await act(async () => buttons(m.close)[0]!.click());
    else if (action === "sign-out") await rerender("SIGNED_OUT");
    else await act(async () => root.render(null));
    const before = project.getState();
    await act(async () => late.resolve(ok(full(A, { name: "LATE-A" }))));
    expect(container.textContent).not.toContain("LATE-A");
    expect(project.getState()).toBe(before);
  });

  it("a 404 closes the panel and reloads the catalog", async () => {
    const { api } = await setup({ getProject: vi.fn().mockResolvedValue({ ok: false, statusCode: 404, error: { code: "NOT_FOUND" } }) });
    const calls = vi.mocked(api.shared.listProjects).mock.calls.length;
    await act(async () => buttons(t.details)[0]!.click());
    expect(container.querySelector("section section")).toBeNull();
    expect(api.shared.listProjects).toHaveBeenCalledTimes(calls + 1);
  });

  it("sign-out removes the panel", async () => {
    const { api, rerender } = await setup();
    await act(async () => buttons(t.details)[0]!.click());
    expect(container.querySelector("section section")).not.toBeNull();
    await rerender("SIGNED_OUT");
    expect(container.querySelector("section section")).toBeNull();
    await act(async () => buttons(t.details)[0]!.click());
    expect(container.querySelector("section section")).toBeNull();
    expect(api.shared.getProject).toHaveBeenCalledTimes(1);
    await rerender("SIGNED_IN");
    expect(container.querySelector("section section")).toBeNull();
  });
});
