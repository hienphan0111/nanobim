// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CurrentProjectStore } from "../current-project.js";
import { ProjectDocumentsPage } from "./project-documents.js";
import type { DocumentItem } from "./project-documents-controller.js";

const P = "11111111-1111-4111-8111-111111111111";
const Q = "22222222-2222-4222-8222-222222222222";
const doc = (name: string, projectId = P): DocumentItem => ({
  id: projectId,
  projectId,
  code: "A-01",
  name,
  kind: "PDF",
  sourceRevisionId: P,
  calcRunId: null,
  ownerId: P,
  revision: 1,
  state: "READY",
});
const ok = (items: DocumentItem[], nextCursor: string | null = null) => ({ result: { items, nextCursor } });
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
  vi.unstubAllGlobals();
});

function setup(enabledMethods: string[] = []) {
  const listDocuments = vi.fn();
  const listModels = vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } });
  const listReferences = vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } });
  const getDocument = vi.fn();
  const exportAsset = vi.fn();
  const api = { shared: { listDocuments, getDocument, listModels, listReferences }, assets: { export: exportAsset } };
  const project = new CurrentProjectStore();
  const mount = () => act(async () => {
    root.render(<StrictMode><ProjectDocumentsPage api={api} project={project} bootstrap={{ enabledMethods }} /></StrictMode>);
  });
  return { listDocuments, getDocument, exportAsset, project, mount };
}

function button(label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find((b) => b.textContent === label);
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}

describe("project documents lifecycle", () => {
  it("waits for project selection and loads after Strict Mode replays effects", async () => {
    const { listDocuments, project, mount } = setup();
    await mount();
    expect(listDocuments).not.toHaveBeenCalled();
    expect(container.querySelector("a")?.getAttribute("href")).toBe("#/project-management");
    listDocuments.mockResolvedValue(ok([doc("Selected document")]));
    await act(async () => select(project, P));
    expect(listDocuments.mock.calls[0]?.[0]).toEqual({ path: { projectId: P }, query: { limit: 50 } });
    expect(container.textContent).toContain("Selected document");
  });

  it("drops a late page on project switch and clears the page when selection is cleared", async () => {
    const { listDocuments, project, mount } = setup();
    select(project, P);
    listDocuments.mockResolvedValue(ok([doc("P document")], "opaque=="));
    await mount();
    let resolve!: (value: ReturnType<typeof ok>) => void;
    listDocuments.mockReturnValueOnce(new Promise<ReturnType<typeof ok>>((r) => { resolve = r; }));
    await act(async () => button("Tải thêm").click());
    expect(listDocuments.mock.lastCall?.[0]).toEqual({ path: { projectId: P }, query: { limit: 50, cursor: "opaque==" } });
    listDocuments.mockResolvedValue(ok([doc("Q document", Q)]));
    await act(async () => select(project, Q));
    expect(listDocuments.mock.lastCall?.[0]).toEqual({ path: { projectId: Q }, query: { limit: 50 } });
    await act(async () => resolve(ok([doc("Late P document")])));
    expect(container.textContent).toContain("Q document");
    expect(container.textContent).not.toContain("P document");
    expect(container.textContent).not.toContain("Tải thêm");
    const calls = listDocuments.mock.calls.length;
    await act(async () => project.clear());
    expect(container.textContent).not.toContain("Q document");
    expect(listDocuments).toHaveBeenCalledTimes(calls);
  });

  it.each([
    [422, "INVALID_CURSOR"],
    [422, "VALIDATION_FAILED"],
    [403, "FORBIDDEN"],
    [500, "INTERNAL"],
  ])("offers explicit recovery for HTTP %i with code %s", async (statusCode, code) => {
    const { listDocuments, project, mount } = setup();
    select(project, P);
    listDocuments.mockResolvedValue(ok([doc("Original document")], "cursor"));
    await mount();
    listDocuments.mockResolvedValue({ statusCode, error: { code } });
    await act(async () => button("Tải thêm").click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(code);
    if (statusCode === 422) expect(container.querySelectorAll("tbody tr")).toHaveLength(0);
    const calls = listDocuments.mock.calls.length;
    listDocuments.mockResolvedValue(ok([doc("Recovered document")]));
    await act(async () => button("Tải lại").click());
    expect(listDocuments).toHaveBeenCalledTimes(calls + 1);
    expect(listDocuments.mock.lastCall?.[0]).toEqual({ path: { projectId: P }, query: { limit: 50 } });
    expect(container.textContent).toContain("Recovered document");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).not.toContain("Tải lại");
  });

  it("opens a detail panel per row, replaces it on another row and hides it on project change", async () => {
    const { listDocuments, getDocument, project, mount } = setup();
    select(project, P);
    const a = { ...doc("Doc A"), id: "da" };
    const b = { ...doc("Doc B"), id: "db", code: "B-02" };
    listDocuments.mockResolvedValue(ok([a, b]));
    let releaseA!: () => void;
    const aReply = new Promise<{ result: DocumentItem }>((resolve) => { releaseA = () => resolve({ result: a }); });
    getDocument.mockImplementation(({ path }: { path: { documentId: string } }) =>
      path.documentId === "da" ? aReply : Promise.resolve({ result: b }));
    await mount();
    const open = (code: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="Mở ${code}"]`)!;
    await act(async () => open("A-01").click());
    expect(getDocument).toHaveBeenLastCalledWith({ path: { projectId: P, documentId: "da" } });
    expect(container.querySelector("aside")?.textContent).toContain("Chi tiết tài liệu");
    await act(async () => open("B-02").click());
    expect(getDocument).toHaveBeenLastCalledWith({ path: { projectId: P, documentId: "db" } });
    // A's late reply lands after B was opened; its disposed controller must not touch the panel.
    await act(async () => releaseA());
    expect(container.querySelectorAll("aside")).toHaveLength(1);
    expect(container.querySelector("aside")?.textContent).toContain("Doc B");
    expect(container.querySelector("aside")?.textContent).not.toContain("Doc A");
    listDocuments.mockResolvedValue(ok([doc("Q document", Q)]));
    await act(async () => select(project, Q));
    expect(container.querySelector("aside")).toBeNull();
  });

  it.each([
    [[], false],
    [["assets.export"], true],
  ])("shows the source download only when enabledMethods is %j", async (enabledMethods, shown) => {
    const { listDocuments, getDocument, exportAsset, project, mount } = setup(enabledMethods);
    select(project, P);
    const a = { ...doc("Doc A"), id: "da", sourceRevisionId: Q };
    listDocuments.mockResolvedValue(ok([a]));
    getDocument.mockResolvedValue({ result: a });
    await mount();
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Mở A-01"]')!.click());
    const download = [...container.querySelectorAll<HTMLButtonElement>("aside button")].find((b) => b.textContent === "Tải xuống bản gốc");
    expect(download !== undefined).toBe(shown);
    if (!download) return;
    exportAsset.mockResolvedValue({ result: { cancelled: false, saved: true } });
    await act(async () => download.click());
    expect(exportAsset).toHaveBeenCalledTimes(1);
    expect(exportAsset).toHaveBeenCalledWith({ projectId: P, assetRevisionId: Q });
    expect(container.querySelector("aside")?.textContent).toContain("Đã lưu file.");
  });
});
