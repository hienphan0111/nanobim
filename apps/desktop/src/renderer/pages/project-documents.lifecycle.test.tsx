// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeEvents } from "../project-events.test-helpers.js";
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
  currentRevisionId: P,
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
  const api = { shared: { listDocuments, getDocument, listModels, listReferences, finalizeUpload: vi.fn(), getJob: vi.fn(), cancelJob: vi.fn(), createDocument: vi.fn(), createDocumentRevision: vi.fn(), createReference: vi.fn(), approveReference: vi.fn(), archiveReference: vi.fn(), listMembers: vi.fn(), getDocumentPages: vi.fn() }, assets: { export: exportAsset, pick: vi.fn(), upload: vi.fn() } };
  const project = new CurrentProjectStore();
  const events = fakeEvents();
  const mount = () => act(async () => {
    root.render(<StrictMode><ProjectDocumentsPage api={api} events={events} project={project} bootstrap={{ enabledMethods }} /></StrictMode>);
  });
  return { listDocuments, getDocument, exportAsset, project, mount, events };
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

  describe("source-change banner", () => {
    const BANNER = "Tài liệu đã thay đổi";
    const bannerButton = () => {
      const found = container.querySelector('[role="status"] button');
      if (!(found instanceof HTMLButtonElement)) throw new Error("Missing banner button");
      return found;
    };
    const mountSelected = async (s: ReturnType<typeof setup>) => {
      select(s.project, P);
      s.listDocuments.mockResolvedValue(ok([doc("Doc")]));
      await s.mount();
    };

    it("subscribes to the project and shows the banner only for source.* events of this project", async () => {
      const s = setup();
      await mountSelected(s);
      expect(s.events.subscribe.mock.lastCall?.[0]).toEqual({ path: { projectId: P } });
      await act(async () => s.events.emit({ eventId: "e1", type: "issue.created", projectId: P }));
      await act(async () => s.events.emit({ eventId: "e2", type: "source.revoked", projectId: Q }));
      expect(container.textContent).not.toContain(BANNER);
      await act(async () => s.events.emit({ eventId: "e3", type: "source.revoked", projectId: P }));
      expect(container.textContent).toContain(BANNER);
    });

    it("reloads the list once on click and hides the banner", async () => {
      const s = setup();
      await mountSelected(s);
      await act(async () => s.events.emit({ eventId: "e1", type: "source.ready", projectId: P }));
      const calls = s.listDocuments.mock.calls.length;
      await act(async () => bannerButton().click());
      expect(s.listDocuments.mock.calls.length).toBe(calls + 1);
      expect(container.textContent).not.toContain(BANNER);
    });

    it("also reloads the open detail panel once", async () => {
      const s = setup();
      s.getDocument.mockResolvedValue({ result: doc("Doc") });
      await mountSelected(s);
      await act(async () => button("Mở").click());
      const detailCalls = s.getDocument.mock.calls.length;
      expect(detailCalls).toBeGreaterThan(0);
      await act(async () => s.events.emit({ eventId: "e1", type: "source.revoked", projectId: P }));
      const listCalls = s.listDocuments.mock.calls.length;
      await act(async () => bannerButton().click());
      expect(s.listDocuments.mock.calls.length).toBe(listCalls + 1);
      expect(s.getDocument.mock.calls.length).toBe(detailCalls + 1);
    });

    it("keeps the list usable without a banner when subscribe rejects", async () => {
      const s = setup();
      s.events.subscribe.mockRejectedValue(new Error("nope"));
      await mountSelected(s);
      expect(container.textContent).toContain("Doc");
      expect(container.textContent).not.toContain(BANNER);
    });

    it("unsubscribes the old project and subscribes for the new one on switch", async () => {
      const s = setup();
      await mountSelected(s);
      const live = s.events.unsubscribes.at(-1)!;
      expect(live).not.toHaveBeenCalled();
      const before = s.events.subscribe.mock.calls.length;
      await act(async () => select(s.project, Q));
      expect(live).toHaveBeenCalledTimes(1);
      expect(s.events.subscribe.mock.calls.length).toBeGreaterThan(before);
      expect(s.events.subscribe.mock.lastCall?.[0]).toEqual({ path: { projectId: Q } });
    });
  });
});
