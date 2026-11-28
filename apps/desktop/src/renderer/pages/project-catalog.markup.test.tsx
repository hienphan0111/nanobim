// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBridgeApi, type BridgeApi, type BridgeResponse } from "@mach-bim/desktop-preload";
import { CurrentProjectStore } from "../current-project.js";
import { PreferencesStore } from "../preferences-store.js";
import { desktopMessages } from "../messages.js";
import { fakeEvents } from "../project-events.test-helpers.js";
import { ProjectCatalogPage } from "./project-catalog.js";
import type { ProjectDto } from "./project-detail-controller.js";

const ID = "00000000-0000-4000-8000-000000000001";
const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const t = desktopMessages.projectCatalog;
const full = (id: string, over: Partial<ProjectDto> = {}): ProjectDto => ({
  id, code: id === A ? "A-1" : "B-1", name: id === A ? "Alpha" : "Beta", ownerId: "u1", mode: "DESIGN", timezone: "UTC",
  archived: false, revision: 1, settingsScopeId: "s", ...over,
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

async function setup(listProjects: unknown) {
  const base = createBridgeApi({ invoke: vi.fn() }, { rendererSessionId: ID });
  const getProject = vi.fn(async ({ path }: { path: { projectId: string } }): Promise<BridgeResponse<"shared.getProject">> => ({
    bridgeVersion: 1, requestId: A, rendererSessionId: ID, method: "shared.getProject",
    ok: true, statusCode: 200, result: full(path.projectId), etag: 'W/"e1"',
  }));
  const api = { ...base, shared: { ...base.shared, listProjects, getProject } } as BridgeApi;
  await act(async () =>
    root.render(
      <ProjectCatalogPage
        events={fakeEvents()}
        api={api}
        project={new CurrentProjectStore()}
        preferences={new PreferencesStore()}
        bootstrap={{
          bridgeVersion: 1, specVersion: "2.2", rendererSessionId: ID, authState: "SIGNED_IN", userId: ID,
          agentState: "OFFLINE", agentBuildHash: null, enabledMethods: ["shared.listProjects", "shared.createProject"],
        }}
      />,
    ),
  );
}
const button = (label: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === label);

describe("project catalog markup", () => {
  it("renders heading, primary create button, data table and badges", async () => {
    await setup(vi.fn().mockResolvedValue({ result: { items: [full(A), full(B, { archived: true })], nextCursor: null } }));
    expect(container.querySelector(".app-heading h1")?.textContent).toBe(t.title);
    expect(container.querySelectorAll("h1")).toHaveLength(1);
    expect(button("Dự án mới")?.matches("button.button.primary")).toBe(true);
    expect(container.querySelector(".table-scroll > table.data-table")).not.toBeNull();
    const rows = container.querySelectorAll("tbody tr");
    expect(rows[0]!.querySelector(".badge.green")).not.toBeNull();
    expect(rows[1]!.querySelector(".badge.gray")?.textContent).toBe(t.archivedLabel);
    const select = [...rows[1]!.querySelectorAll("button")].find((b) => b.textContent === t.select)!;
    expect(select.disabled).toBe(true);
    expect(select.matches(".button.small")).toBe(true);
  });

  it("shows an empty state for an empty catalog", async () => {
    await setup(vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } }));
    expect(container.querySelector(".empty-state")).not.toBeNull();
  });

  it("shows a red alert note on load errors", async () => {
    await setup(vi.fn().mockResolvedValue({ error: { code: "INTERNAL" } }));
    expect(container.querySelector(".note.red[role=alert]")).not.toBeNull();
  });

  it("puts create and detail inputs inside label.field", async () => {
    await setup(vi.fn().mockResolvedValue({ result: { items: [full(A)], nextCursor: null } }));
    await act(async () => button("Dự án mới")!.click());
    const inputs = [...container.querySelectorAll("form[aria-label] input, form[aria-label] select")];
    expect(inputs.length).toBeGreaterThan(0);
    for (const i of inputs) expect(i.closest("label.field")).not.toBeNull();
    await act(async () => button(t.details)!.click());
    const detail = container.querySelector("section.panel[aria-labelledby]")!;
    const fields = [...detail.querySelectorAll("form[aria-label] input, form[aria-label] select")];
    expect(fields.length).toBeGreaterThan(0);
    for (const i of fields) expect(i.closest("label.field")).not.toBeNull();
  });
});
