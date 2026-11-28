// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CurrentProjectStore } from "../current-project.js";

import { PreferencesStore } from "../preferences-store.js";
import { fakeEvents } from "../project-events.test-helpers.js";
import { familyCatalogMessages as t } from "./family-catalog-messages.js";
import { FamilyCatalogPage } from "./family-catalog.js";

const family = (id: string, qaState: string) => ({
  id: `00000000-0000-4000-8000-00000000000${id}`,
  revisionId: "00000000-0000-4000-8000-000000000002",
  catalogId: "00000000-0000-4000-8000-000000000003",
  name: `F${id}`,
  category: "Doors",
  types: [],
  qaState,
  revitMajor: 2024,
});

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

async function mount(listFamilies: ReturnType<typeof vi.fn>) {
  await act(async () => {
    root.render(
      <FamilyCatalogPage events={fakeEvents()} api={{ shared: { listFamilies } } as never} bootstrap={{} as never} project={new CurrentProjectStore()} preferences={new PreferencesStore()} />,
    );
  });
}

describe("family catalog markup", () => {
  it("has the page heading as the only h1", async () => {
    await mount(vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } }));
    expect(container.querySelectorAll("h1")).toHaveLength(1);
    expect(container.querySelector(".app-heading h1")?.textContent).toBe(t.title);
    expect(container.querySelector(".app-heading .eyebrow")?.textContent).toBe(t.eyebrow);
  });

  it("renders a data table with a QA badge tone per state and load-more at the bottom", async () => {
    await mount(
      vi.fn().mockResolvedValue({
        result: { items: [family("1", "APPROVED"), family("2", "PENDING"), family("3", "REJECTED")], nextCursor: "c" },
      }),
    );
    const tones = [...container.querySelectorAll("table.data-table tbody .badge")].map((b) => b.className);
    expect(tones).toEqual(["badge green", "badge amber", "badge red"]);
    expect(container.querySelector(".table-bottom button")?.textContent).toBe(t.loadMore);
  });

  it("shows an empty state when there are no families", async () => {
    await mount(vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } }));
    expect(container.querySelector(".empty-state")?.textContent).toContain(t.empty);
  });

  it("shows a red alert note on error", async () => {
    await mount(vi.fn().mockResolvedValue({ statusCode: 500, error: { code: "INTERNAL" } }));
    expect(container.querySelector(".note.red[role=alert]")).not.toBeNull();
  });
});
