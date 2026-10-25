// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CurrentProjectStore } from "../current-project.js";
import { PreferencesStore } from "../preferences-store.js";
import { familyCatalogMessages as t } from "./family-catalog-messages.js";
import { FamilyCatalogPage } from "./family-catalog.js";
import { fakeEvents } from "../project-events.test-helpers.js";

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

const family = {
  id: "00000000-0000-4000-8000-000000000001",
  revisionId: "00000000-0000-4000-8000-000000000002",
  catalogId: "00000000-0000-4000-8000-000000000003",
  name: "Cửa đi D1",
  category: "Doors",
  types: [{ id: "00000000-0000-4000-8000-000000000004", name: "900x2100" }],
  qaState: "PENDING",
  revitMajor: 2024,
};

describe("family catalog lifecycle", () => {
  it("loads under StrictMode, labels qaState as text and expands type names", async () => {
    const listFamilies = vi.fn().mockResolvedValue({ result: { items: [family], nextCursor: null } });
    await act(async () => {
      root.render(
        <StrictMode>
          <FamilyCatalogPage events={fakeEvents()} api={{ shared: { listFamilies } } as never} bootstrap={{} as never} project={new CurrentProjectStore()} preferences={new PreferencesStore()} />
        </StrictMode>,
      );
    });
    expect(listFamilies).toHaveBeenCalledWith({ query: { limit: 50 } });
    expect(container.textContent).toContain(family.name);
    expect(container.textContent).toContain(t.qaPending);
    expect(container.textContent).not.toContain("900x2100");
    const expand = [...container.querySelectorAll("button")].find((b) => b.textContent === t.expand);
    await act(async () => expand?.click());
    expect(container.querySelector(`ul[aria-label="${t.typesList}"]`)?.textContent).toBe("900x2100");
  });

  it("shows Tải lại after a 422 and reload() reissues the request", async () => {
    const listFamilies = vi.fn().mockResolvedValue({ statusCode: 422, error: { code: "VALIDATION_FAILED" } });
    await act(async () => {
      root.render(
        <StrictMode>
          <FamilyCatalogPage events={fakeEvents()} api={{ shared: { listFamilies } } as never} bootstrap={{} as never} project={new CurrentProjectStore()} preferences={new PreferencesStore()} />
        </StrictMode>,
      );
    });
    const find = () => [...container.querySelectorAll("button")].find((b) => b.textContent === t.reload);
    expect(find()).toBeDefined();
    const calls = listFamilies.mock.calls.length;
    listFamilies.mockResolvedValue({ result: { items: [family], nextCursor: null } });
    await act(async () => find()?.click());
    expect(listFamilies.mock.calls.length).toBe(calls + 1);
    expect(container.textContent).toContain(family.name);
    expect(find()).toBeUndefined();
  });
});
