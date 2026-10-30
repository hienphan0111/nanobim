import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { fakeEvents } from "../project-events.test-helpers.js";
import { CurrentProjectStore } from "../current-project.js";
import { ProjectDocumentsPage } from "./project-documents.js";
import { ModelTable, modelStateLabel } from "./project-models.js";
import type { ModelItem } from "./project-models-controller.js";

const base: ModelItem = {
  id: "m1",
  projectId: "p",
  documentKey: "k",
  identityKind: "CLOUD",
  displayName: "Tòa A",
  state: "MATCHED",
  revision: 4,
};

describe("project models markup", () => {
  it("renders all six states as text and unknown ones raw with the suffix", () => {
    const states = ["UNBOUND", "CLOSED", "MATCHED", "MISMATCH", "AMBIGUOUS", "STALE"] as const;
    const html = renderToStaticMarkup(
      <ModelTable items={states.map((state, n) => ({ ...base, id: `m${n}`, state }))} />,
    );
    for (const label of ["Chưa liên kết", "Đã đóng", "Khớp", "Không khớp", "Mơ hồ", "Cũ"]) {
      expect(html).toContain(`<td>${label}</td>`);
    }
    expect(html).toContain("Tòa A");
    expect(html).toContain("<td>CLOUD</td>");
    expect(html).toContain("<td>4</td>");
    expect(modelStateLabel("FUTURE")).toBe("FUTURE (Không xác định)");
    expect(modelStateLabel("toString")).toBe("toString (Không xác định)");
  });

  it("makes no model request without a selected project", () => {
    const api = { shared: { listDocuments: vi.fn(), getDocument: vi.fn(), listModels: vi.fn(), listReferences: vi.fn(), finalizeUpload: vi.fn(), getJob: vi.fn(), cancelJob: vi.fn(), createDocument: vi.fn(), createDocumentRevision: vi.fn(), createReference: vi.fn(), approveReference: vi.fn(), archiveReference: vi.fn(), listMembers: vi.fn(), getDocumentPages: vi.fn() }, assets: { export: vi.fn(), pick: vi.fn(), upload: vi.fn() } };
    const html = renderToStaticMarkup(<ProjectDocumentsPage api={api} events={fakeEvents()} project={new CurrentProjectStore()} />);
    expect(html).toContain("Chọn dự án");
    expect(api.shared.listModels).not.toHaveBeenCalled();
  });
});
