// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CurrentProjectStore } from "../current-project.js";
import { HistoryPage } from "./history.js";
import type { AuditItem } from "./history-controller.js";

const P = "11111111-1111-4111-8111-111111111111";
const Q = "22222222-2222-4222-8222-222222222222";
const ev = (action: string, projectId: string, id = action): AuditItem => ({
  id,
  projectId,
  actorId: Q,
  action,
  entityId: Q,
  entityRevision: 1,
  outcome: "SUCCESS",
  correlationId: Q,
  occurredAt: "2026-10-19T17:30:00Z",
});
const ok = (items: AuditItem[], nextCursor: string | null = null) => ({ result: { items, nextCursor } });
const select = (store: CurrentProjectStore, projectId: string) =>
  store.select({ projectId, code: projectId, name: projectId, timezone: "Asia/Ho_Chi_Minh" });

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

function setup() {
  const readAudit = vi.fn();
  const api = { shared: { readAudit } };
  const project = new CurrentProjectStore();
  const mount = () =>
    act(async () => {
      root.render(
        <StrictMode>
          <HistoryPage api={api} project={project} />
        </StrictMode>,
      );
    });
  return { readAudit, project, mount };
}

function button(label: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll("button")].find((b) => b.textContent === label);
}

describe("history lifecycle", () => {
  it("loads after Strict Mode replays effects and shows the project-zone date", async () => {
    const { readAudit, project, mount } = setup();
    await mount();
    expect(readAudit).not.toHaveBeenCalled();
    readAudit.mockResolvedValue(ok([ev("issue.create", P)]));
    await act(async () => select(project, P));
    expect(readAudit.mock.lastCall?.[0]).toEqual({ path: { projectId: P }, query: { limit: 50 } });
    expect(container.textContent).toContain("issue.create");
    expect(container.textContent).toContain("2026-10-20");
  });

  it("drops a late page from the previous project after a switch", async () => {
    const { readAudit, project, mount } = setup();
    select(project, P);
    let resolveOld!: (v: ReturnType<typeof ok>) => void;
    readAudit.mockReturnValue(new Promise<ReturnType<typeof ok>>((r) => (resolveOld = r)));
    await mount();
    readAudit.mockResolvedValue(ok([ev("new.project", Q)]));
    await act(async () => select(project, Q));
    await act(async () => resolveOld(ok([ev("old.project", P)])));
    expect(container.textContent).toContain("new.project");
    expect(container.textContent).not.toContain("old.project");
  });

  it("shows Reload on 422 and does not retry until clicked", async () => {
    const { readAudit, project, mount } = setup();
    select(project, P);
    readAudit.mockResolvedValue(ok([ev("first", P)], "cur"));
    await mount();
    const callsBefore = readAudit.mock.calls.length;
    readAudit.mockResolvedValueOnce({ statusCode: 422, error: { code: "INVALID_CURSOR" } });
    await act(async () => button("Tải thêm")?.click());
    expect(readAudit).toHaveBeenCalledTimes(callsBefore + 1);
    expect(container.textContent).not.toContain("first");
    const reload = button("Tải lại");
    expect(reload).toBeDefined();
    readAudit.mockResolvedValueOnce(ok([ev("again", P)]));
    await act(async () => reload?.click());
    expect(readAudit.mock.lastCall?.[0]).toEqual({ path: { projectId: P }, query: { limit: 50 } });
    expect(container.textContent).toContain("again");
  });
});
