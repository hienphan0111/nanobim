import { createBridgeApi } from "@mach-bim/desktop-preload";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { desktopMessages } from "../messages.js";
import { CurrentProjectStore } from "../current-project.js";
import { PreferencesStore } from "../preferences-store.js";
import { PageOutlet, pageRegistry } from "./registry.js";
import { ProjectCatalogPage } from "./project-catalog.js";
import { fakeEvents } from "../project-events.test-helpers.js";

describe("ProjectCatalogPage", () => {
  const api = createBridgeApi({ invoke: async () => { throw new Error("SSR must not request data"); } }, {
    rendererSessionId: "00000000-0000-4000-8000-000000000001",
  });
  const html = renderToStaticMarkup(
    <ProjectCatalogPage events={fakeEvents()} api={api} project={new CurrentProjectStore()} preferences={new PreferencesStore()} bootstrap={{
      bridgeVersion: 1, specVersion: "2.2", rendererSessionId: "00000000-0000-4000-8000-000000000001",
      authState: "SIGNED_IN", userId: "00000000-0000-4000-8000-000000000002",
      agentState: "OFFLINE", agentBuildHash: null, enabledMethods: ["shared.listProjects"],
    }} />,
  );

  it("renders the filters, the table headers and no page index or total", () => {
    const t = desktopMessages.projectCatalog;
    for (const s of [t.title, t.search, t.status, t.phase, t.memberOnly, t.code, t.name, t.mode, t.archived]) {
      expect(html).toContain(s);
    }
    expect(html).not.toMatch(/Trang \d|Tổng|total/i);
    expect(html).not.toContain(t.loadMore);
  });

  it("hides the New project toggle without shared.createProject and shows it with", () => {
    const boot = (enabledMethods: string[]) => ({
      bridgeVersion: 1 as const, specVersion: "2.2" as const, rendererSessionId: "00000000-0000-4000-8000-000000000001",
      authState: "SIGNED_IN" as const, userId: "00000000-0000-4000-8000-000000000002",
      agentState: "OFFLINE" as const, agentBuildHash: null, enabledMethods,
    });
    const render = (methods: string[]) =>
      renderToStaticMarkup(<ProjectCatalogPage events={fakeEvents()} api={api} project={new CurrentProjectStore()} preferences={new PreferencesStore()} bootstrap={boot(methods)} />);
    expect(html).not.toContain("Dự án mới");
    expect(render(["shared.listProjects", "shared.createProject"])).toContain("Dự án mới");
  });

  it("is registered for project-management", () => {
    expect(pageRegistry["project-management"]).toBe(ProjectCatalogPage);
    expect(typeof PageOutlet).toBe("function");
  });
});
