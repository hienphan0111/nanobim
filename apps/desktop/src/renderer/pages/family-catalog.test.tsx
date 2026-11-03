import { createBridgeApi } from "@mach-bim/desktop-preload";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CurrentProjectStore } from "../current-project.js";
import { PreferencesStore } from "../preferences-store.js";
import { familyCatalogMessages as t } from "./family-catalog-messages.js";
import { FamilyCatalogPage } from "./family-catalog.js";
import { fakeEvents } from "../project-events.test-helpers.js";
import { PageOutlet, pageRegistry } from "./registry.js";

describe("FamilyCatalogPage", () => {
  const api = createBridgeApi({ invoke: async () => { throw new Error("SSR must not request data"); } }, {
    rendererSessionId: "00000000-0000-4000-8000-000000000001",
  });
  const html = renderToStaticMarkup(
    <FamilyCatalogPage events={fakeEvents()} api={api} project={new CurrentProjectStore()} preferences={new PreferencesStore()} bootstrap={{
      bridgeVersion: 1, specVersion: "2.2", rendererSessionId: "00000000-0000-4000-8000-000000000001",
      authState: "SIGNED_IN", userId: "00000000-0000-4000-8000-000000000002",
      agentState: "OFFLINE", agentBuildHash: null, enabledMethods: ["shared.listFamilies"],
    }} />,
  );

  it("renders search and the column headers", () => {
    for (const s of [t.title, t.search, t.name, t.category, t.revitMajor, t.qaState, t.types]) expect(html).toContain(s);
    expect(html).not.toContain(t.loadMore);
  });

  it("is registered for families", () => {
    expect(pageRegistry.families).toBe(FamilyCatalogPage);
    expect(typeof PageOutlet).toBe("function");
  });
});
