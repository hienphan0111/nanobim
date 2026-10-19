import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { desktopMessages } from "../messages.js";
import { CurrentProjectStore } from "../current-project.js";
import { PageOutlet, pageRegistry } from "./registry.js";
import { ProjectCatalogPage } from "./project-catalog.js";

describe("ProjectCatalogPage", () => {
  const api = { shared: { listProjects: async () => ({ error: { code: "INTERNAL" } }) } } as never;
  const html = renderToStaticMarkup(
    <ProjectCatalogPage api={api} project={new CurrentProjectStore()} bootstrap={{} as never} />,
  );

  it("renders the filters, the table headers and no page index or total", () => {
    const t = desktopMessages.projectCatalog;
    for (const s of [t.title, t.search, t.status, t.phase, t.memberOnly, t.code, t.name, t.mode, t.archived]) {
      expect(html).toContain(s);
    }
    expect(html).not.toMatch(/Trang \d|Tổng|total/i);
    expect(html).not.toContain(t.loadMore);
  });

  it("is registered for project-management", () => {
    expect(pageRegistry["project-management"]).toBe(ProjectCatalogPage);
    expect(typeof PageOutlet).toBe("function");
  });
});
