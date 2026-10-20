import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DocumentFields, DownloadControls, documentKindLabel } from "./document-detail.js";
import { DocumentTable } from "./project-documents.js";
import { DocumentDownloadController } from "./document-download-controller.js";
import type { DocumentDto } from "./document-detail-controller.js";

const doc: DocumentDto = {
  id: "d1", projectId: "p", code: "A-01", name: "n", kind: "DRAWING", sourceRevisionId: "r", currentRevisionId: "r",
  calcRunId: null, ownerId: "o", revision: 3, state: "READY",
};

describe("document detail markup", () => {
  it("shows — for missing pageCount and null calcRunId, 0 for zero", () => {
    const html = renderToStaticMarkup(<DocumentFields document={doc} />);
    expect(html).toContain("<dd>—</dd><dt>Lượt tính</dt><dd>—</dd>");
    expect(renderToStaticMarkup(<DocumentFields document={{ ...doc, pageCount: 0, calcRunId: "c9" }} />)).toContain("<dd>0</dd>");
    expect(renderToStaticMarkup(<DocumentFields document={{ ...doc, calcRunId: "c9" }} />)).toContain("c9");
  });

  it("labels kind and keeps unknown raw", () => {
    expect(documentKindLabel("PDF")).toBe("PDF");
    expect(documentKindLabel("DRAWING")).toBe("Bản vẽ");
    expect(documentKindLabel("X")).toBe("X (Không xác định)");
  });

  it("renders an Open button per row only when onOpen is given", () => {
    expect(renderToStaticMarkup(<DocumentTable items={[doc]} onOpen={() => {}} />)).toContain("Mở");
    expect(renderToStaticMarkup(<DocumentTable items={[doc]} />)).not.toContain("<button");
  });
});

describe("document download button", () => {
  const controller = new DocumentDownloadController({ assets: { export: () => Promise.reject(new Error("unused")) } } as never, "p", "r");
  it("is enabled for READY", () => {
    const html = renderToStaticMarkup(<DownloadControls controller={controller} state="READY" />);
    expect(html).toContain("Tải xuống bản gốc");
    expect(html).not.toContain("disabled");
  });
  it.each(["PROCESSING", "REJECTED"])("is disabled with a reason for %s", (state) => {
    const html = renderToStaticMarkup(<DownloadControls controller={controller} state={state} />);
    expect(html).toContain("disabled");
    expect(html).toContain("Chỉ tải xuống được khi tài liệu ở trạng thái Sẵn sàng.");
  });
});
