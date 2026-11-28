// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CurrentProjectStore } from "../current-project.js";

import { HistoryPage } from "./history.js";
import type { AuditItem } from "./history-controller.js";
import { historyMessages as m } from "./history-messages.js";

const P = "11111111-1111-4111-8111-111111111111";
const item: AuditItem = {
  id: "e1",
  projectId: P,
  actorId: P,
  action: "issue.create",
  entityId: P,
  entityRevision: 1,
  outcome: "SUCCESS",
  correlationId: P,
  occurredAt: "2026-10-19T17:30:00Z",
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

async function mount(readAudit: ReturnType<typeof vi.fn> | null) {
  const project = new CurrentProjectStore();
  if (readAudit !== null) project.select({ projectId: P, code: "P", name: "P", timezone: "Asia/Ho_Chi_Minh" });
  await act(async () => {
    root.render(<HistoryPage api={{ shared: { readAudit: readAudit ?? vi.fn() } } as never} project={project} />);
  });
}

describe("history page markup", () => {
  it("has the page heading as the only h1", async () => {
    await mount(vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } }));
    expect(container.querySelectorAll("h1")).toHaveLength(1);
    expect(container.querySelector(".app-heading h1")?.textContent).toBe(m.title);
    expect(container.querySelector(".app-heading .eyebrow")?.textContent).toBe(m.eyebrow);
  });

  it("renders entries as thread items with a time element and a search with icon", async () => {
    await mount(vi.fn().mockResolvedValue({ result: { items: [item], nextCursor: "c" } }));
    const entry = container.querySelector(".panel .thread .thread-item");
    expect(entry?.querySelector(".thread-dot")).not.toBeNull();
    expect(entry?.querySelector(".thread-meta time")?.textContent).toBe("2026-10-20 00:30:00");
    expect(container.querySelector(".panel-header .search svg")).not.toBeNull();
    expect(container.querySelector(".table-bottom button")?.textContent).toBe(m.loadMore);
  });

  it("shows an empty state when there are no events", async () => {
    await mount(vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } }));
    expect(container.querySelector(".empty-state")?.textContent).toContain(m.empty);
  });

  it("shows a red alert note on error", async () => {
    await mount(vi.fn().mockRejectedValue(new Error("boom")));
    expect(container.querySelector(".note.red[role=alert]")?.textContent).toContain(m.loadFailed);
  });

  it("shows an empty state when no project is selected", async () => {
    await mount(null);
    expect(container.querySelector(".empty-state")).not.toBeNull();
    expect(container.querySelectorAll("h1")).toHaveLength(1);
  });
});
