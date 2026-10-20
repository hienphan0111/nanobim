import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ReferenceTable, referenceCategoryLabel, referenceStateLabel } from "./project-references.js";
import type { ReferenceItem } from "./project-references-controller.js";

const base: ReferenceItem = {
  id: "r1",
  projectId: "p",
  sourceRevisionId: "s",
  code: "TCVN-1",
  title: "Tiêu chuẩn",
  category: "standard",
  ownerId: "o",
  state: "DRAFT",
  revision: 1,
  etag: "e1",
};

describe("project references markup", () => {
  it("shows the published badge only for APPROVED_ACTIVE", () => {
    const published = renderToStaticMarkup(<ReferenceTable items={[{ ...base, state: "APPROVED_ACTIVE" }]} />);
    expect(published).toContain("Đã xuất bản");
    expect(published).not.toContain("Chưa xuất bản");
    for (const state of ["DRAFT", "IN_REVIEW", "SUPERSEDED", "ARCHIVED"] as const) {
      const html = renderToStaticMarkup(<ReferenceTable items={[{ ...base, state }]} />);
      expect(html).toContain("Chưa xuất bản");
    }
  });

  it("renders missing discipline/effectiveDate as — and the date raw", () => {
    const html = renderToStaticMarkup(<ReferenceTable items={[base]} />);
    expect(html.match(/<td>—<\/td>/g)).toHaveLength(2);
    const dated = renderToStaticMarkup(<ReferenceTable items={[{ ...base, discipline: "Kết cấu", effectiveDate: "2026-01-31" }]} />);
    expect(dated).toContain("<td>2026-01-31</td>");
    expect(dated).toContain("<td>Kết cấu</td>");
  });

  it("labels known states/categories and keeps unknown ones raw", () => {
    expect(referenceStateLabel("FUTURE")).toBe("FUTURE (Không xác định)");
    expect(referenceStateLabel("SUPERSEDED")).toBe("Đã thay thế");
    expect(referenceCategoryLabel("bim")).toBe("BIM");
    expect(referenceCategoryLabel("weird")).toBe("weird");
  });
});
