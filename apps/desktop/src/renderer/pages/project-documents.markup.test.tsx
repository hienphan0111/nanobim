// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CurrentProjectStore } from "../current-project.js";
import { fakeEvents } from "../project-events.test-helpers.js";
import { ProjectDocumentsPage, documentStateTone } from "./project-documents.js";
import { projectDocumentsMessages as m } from "./project-documents-messages.js";

type DocumentsApi = ComponentProps<typeof ProjectDocumentsPage>["api"];

const P = "11111111-1111-4111-8111-111111111111";
const doc = {
  id: "d1", projectId: P, code: "A-01", name: "Mặt bằng", kind: "DRAWING", sourceRevisionId: "r",
  currentRevisionId: "r", calcRunId: null, ownerId: "o", revision: 3, state: "READY",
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

async function mount(listDocuments: DocumentsApi["shared"]["listDocuments"], selected = true, upload = false) {
  const project = new CurrentProjectStore();
  if (selected) project.select({ projectId: P, code: "P", name: "Dự án Alpha", timezone: "Asia/Ho_Chi_Minh" });
  const empty = vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } });
  const api: DocumentsApi = {
    shared: {
      listDocuments, listModels: empty, listReferences: empty, getDocument: vi.fn(), listMembers: empty,
      finalizeUpload: vi.fn(), getJob: vi.fn(), cancelJob: vi.fn(), createDocument: vi.fn(),
      createDocumentRevision: vi.fn(), getDocumentPages: vi.fn(), createReference: vi.fn(),
      approveReference: vi.fn(), archiveReference: vi.fn(),
    },
    assets: { export: vi.fn(), pick: vi.fn(), upload: vi.fn() },
  };
  await act(async () => {
    root.render(
      <ProjectDocumentsPage
        api={api}
        events={fakeEvents()}
        project={project}
        bootstrap={{ enabledMethods: upload ? ["assets.upload"] : [] }}
      />,
    );
  });
}

describe("project documents page markup", () => {
  it("shows the current project name as the only h1", async () => {
    await mount(vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } }));
    expect(container.querySelectorAll("h1")).toHaveLength(1);
    expect(container.querySelector(".app-heading h1")?.textContent).toBe("Dự án Alpha");
    expect(container.querySelector(".app-heading .eyebrow")?.textContent).toBe(m.eyebrow);
  });

  it("shows an empty state when no project is selected", async () => {
    await mount(vi.fn(), false);
    expect(container.querySelector(".empty-state")).not.toBeNull();
  });

  it("renders the list as a data table with a status badge and load-more in table-bottom", async () => {
    await mount(vi.fn().mockResolvedValue({ result: { items: [doc], nextCursor: "c" } }));
    expect(container.querySelector("table.data-table")).not.toBeNull();
    expect(container.querySelector("table.data-table .badge.green")?.textContent).toBe(m.states["READY"]);
    expect(container.querySelector(".table-bottom button")?.textContent).toBe(m.loadMore);
  });

  it("shows a list error as a red alert note", async () => {
    await mount(vi.fn().mockRejectedValue(new Error("boom")));
    expect(container.querySelector(".note.red[role=alert]")).not.toBeNull();
  });

  it("puts the upload inputs inside label.field", async () => {
    await mount(vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } }), true, true);
    await act(async () => {
      [...container.querySelectorAll("button")].find((b) => b.textContent === m.upload.open)!.click();
    });
    expect(container.querySelectorAll("form label.field input, form label.field select")).toHaveLength(3);
  });

  it("maps states to tones and falls back to gray", () => {
    expect(documentStateTone("PROCESSING")).toBe("blue");
    expect(documentStateTone("PENDING")).toBe("amber");
    expect(documentStateTone("REJECTED")).toBe("red");
    expect(documentStateTone("WHATEVER")).toBe("gray");
  });
});
