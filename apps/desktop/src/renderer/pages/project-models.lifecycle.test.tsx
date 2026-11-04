// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeEvents } from "../project-events.test-helpers.js";
import { CurrentProjectStore } from "../current-project.js";
import { ProjectDocumentsPage } from "./project-documents.js";
import type { ModelItem } from "./project-models-controller.js";

const P = "11111111-1111-4111-8111-111111111111";
const Q = "22222222-2222-4222-8222-222222222222";
const model = (displayName: string, projectId = P): ModelItem => ({
  id: projectId,
  projectId,
  documentKey: projectId,
  displayName,
  identityKind: "CENTRAL",
  state: "MATCHED",
  revision: 1,
});
const ok = (items: ModelItem[], nextCursor: string | null = null) => ({ result: { items, nextCursor } });
const select = (store: CurrentProjectStore, projectId: string) =>
  store.select({ projectId, code: projectId, name: projectId, timezone: "Asia/Ho_Chi_Minh" });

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
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup() {
  const listDocuments = vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } });
  const listModels = vi.fn();
  const listOpenDocuments = vi.fn().mockResolvedValue({ result: { deviceId: P, items: [{
    sessionId: P, revitMajor: 2025, documentKey: "SENTINEL-OPEN-DOCUMENT", identityKind: "CLOUD",
    displayName: "Open model", epoch: 3, active: true,
  }] } });
  const listReferences = vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } });
  const api = { local: { listOpenDocuments }, shared: { bindModel: vi.fn(), listDocuments, getDocument: vi.fn(), listModels, listReferences, finalizeUpload: vi.fn(), getJob: vi.fn(), cancelJob: vi.fn(), createDocument: vi.fn(), createDocumentRevision: vi.fn(), createReference: vi.fn(), approveReference: vi.fn(), archiveReference: vi.fn(), listMembers: vi.fn(), getDocumentPages: vi.fn() }, assets: { export: vi.fn(), pick: vi.fn(), upload: vi.fn() } };
  const project = new CurrentProjectStore();
  const mount = (enabledMethods: string[] = []) => act(async () => {
    root.render(<StrictMode><ProjectDocumentsPage api={api} events={fakeEvents()} project={project} bootstrap={{ enabledMethods }} /></StrictMode>);
  });
  return { listModels, listOpenDocuments, project, mount };
}

function button(label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find((b) => b.textContent === label);
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}

describe("project models lifecycle", () => {
  it("mounts open documents above models only while enabled and stops polling when disabled", async () => {
    vi.useFakeTimers();
    const { listModels, listOpenDocuments, project, mount } = setup();
    listModels.mockResolvedValue(ok([model("Existing model")]));
    select(project, P);
    await mount();
    expect(listOpenDocuments).not.toHaveBeenCalled();
    expect(container.querySelector("#open-documents-title")).toBeNull();

    await mount(["local.listOpenDocuments"]);
    const section = container.querySelector("#open-documents-title")!.closest("section")!;
    expect(section.nextElementSibling?.querySelector("tbody")?.textContent).toContain("Existing model");
    expect(section.textContent).toContain("Open model");
    expect(container.innerHTML).not.toContain("SENTINEL-OPEN-DOCUMENT");
    const calls = listOpenDocuments.mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(listOpenDocuments).toHaveBeenCalledTimes(calls + 1);

    await mount();
    const stoppedCalls = listOpenDocuments.mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(listOpenDocuments).toHaveBeenCalledTimes(stoppedCalls);
    expect(container.querySelector("#open-documents-title")).toBeNull();
  });

  it("waits for project selection and loads after Strict Mode replays effects", async () => {
    const { listModels, project, mount } = setup();
    await mount();
    expect(listModels).not.toHaveBeenCalled();
    expect(container.querySelector("a")?.getAttribute("href")).toBe("#/project-management");
    listModels.mockResolvedValue(ok([model("Selected model")]));
    await act(async () => select(project, P));
    expect(listModels.mock.calls[0]?.[0]).toEqual({ path: { projectId: P }, query: { limit: 50 } });
    expect(container.textContent).toContain("Selected model");
  });

  it("drops a late page on project switch and clears the page when selection is cleared", async () => {
    const { listModels, project, mount } = setup();
    select(project, P);
    listModels.mockResolvedValue(ok([model("P model")], "opaque=="));
    await mount();
    let resolve!: (value: ReturnType<typeof ok>) => void;
    listModels.mockReturnValueOnce(new Promise<ReturnType<typeof ok>>((r) => { resolve = r; }));
    await act(async () => button("Tải thêm").click());
    expect(listModels.mock.lastCall?.[0]).toEqual({ path: { projectId: P }, query: { limit: 50, cursor: "opaque==" } });
    listModels.mockResolvedValue(ok([model("Q model", Q)]));
    await act(async () => select(project, Q));
    expect(listModels.mock.lastCall?.[0]).toEqual({ path: { projectId: Q }, query: { limit: 50 } });
    await act(async () => resolve(ok([model("Late P model")])));
    expect(container.textContent).toContain("Q model");
    expect(container.textContent).not.toContain("P model");
    expect(container.textContent).not.toContain("Tải thêm");
    listModels.mockReturnValueOnce(new Promise<ReturnType<typeof ok>>((r) => { resolve = r; }));
    await act(async () => {
      container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    const calls = listModels.mock.calls.length;
    await act(async () => project.clear());
    await act(async () => resolve(ok([model("Late Q model", Q)])));
    expect(container.textContent).toContain("Chọn dự án");
    expect(container.textContent).not.toContain("Late Q model");
    expect(container.textContent).not.toContain("Q model");
    expect(listModels).toHaveBeenCalledTimes(calls);
  });

  it.each([
    [422, "INVALID_CURSOR"],
    [422, "VALIDATION_FAILED"],
    [403, "FORBIDDEN"],
    [500, "INTERNAL"],
  ])("offers explicit recovery for HTTP %i with code %s", async (statusCode, code) => {
    const { listModels, project, mount } = setup();
    select(project, P);
    listModels.mockResolvedValue(ok([model("Original model")], "cursor"));
    await mount();
    listModels.mockResolvedValue({ statusCode, error: { code } });
    await act(async () => button("Tải thêm").click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(code);
    if (statusCode === 422) expect(container.querySelectorAll("tbody tr")).toHaveLength(0);
    const calls = listModels.mock.calls.length;
    listModels.mockResolvedValue(ok([model("Recovered model")]));
    await act(async () => button("Tải lại").click());
    expect(listModels).toHaveBeenCalledTimes(calls + 1);
    expect(listModels.mock.lastCall?.[0]).toEqual({ path: { projectId: P }, query: { limit: 50 } });
    expect(container.textContent).toContain("Recovered model");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).not.toContain("Tải lại");
  });
});
