import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { fakeEvents } from "../project-events.test-helpers.js";
import { CurrentProjectStore } from "../current-project.js";
import { DocumentTable, ProjectDocumentsPage, documentStateLabel, formatPageCount } from "./project-documents.js";
import type { DocumentItem } from "./project-documents-controller.js";

const base: DocumentItem = {
  id: "d1",
  projectId: "p",
  code: "A-01",
  name: "Mặt bằng",
  kind: "DRAWING",
  sourceRevisionId: "r",
  currentRevisionId: "r",
  calcRunId: null,
  ownerId: "o",
  revision: 3,
  state: "READY",
};

describe("project documents markup", () => {
  it("prompts to select a project and makes no call", () => {
    const api = { shared: { listDocuments: vi.fn(), getDocument: vi.fn(), listModels: vi.fn(), listReferences: vi.fn(), finalizeUpload: vi.fn(), getJob: vi.fn(), cancelJob: vi.fn(), createDocument: vi.fn(), createDocumentRevision: vi.fn(), createReference: vi.fn(), approveReference: vi.fn(), archiveReference: vi.fn(), listMembers: vi.fn(), getDocumentPages: vi.fn() }, assets: { export: vi.fn(), pick: vi.fn(), upload: vi.fn() } };
    const html = renderToStaticMarkup(<ProjectDocumentsPage api={api} events={fakeEvents()} project={new CurrentProjectStore()} />);
    expect(html).toContain("Chọn dự án");
    expect(api.shared.listDocuments).not.toHaveBeenCalled();
    expect(api.shared.listModels).not.toHaveBeenCalled();
  });

  it("shows — for a missing pageCount and 0 for a real zero", () => {
    expect(formatPageCount(undefined)).toBe("—");
    expect(formatPageCount(0)).toBe("0");
    const html = renderToStaticMarkup(<DocumentTable items={[base, { ...base, id: "d2", pageCount: 0 }]} />);
    expect(html).toContain("<td>—</td>");
    expect(html).toContain("<td>0</td>");
  });

  it("labels states and keeps unknown ones raw", () => {
    const states = ["PROCESSING", "READY", "REJECTED"] as const;
    const html = renderToStaticMarkup(
      <DocumentTable items={states.map((state, n) => ({ ...base, id: `d${n}`, state }))} />,
    );
    for (const label of ["Đang xử lý", "Sẵn sàng", "Bị từ chối"]) {
      expect(html).toContain(label);
    }
    expect(documentStateLabel("ARCHIVED")).toBe("ARCHIVED (Không xác định)");
  });
});
