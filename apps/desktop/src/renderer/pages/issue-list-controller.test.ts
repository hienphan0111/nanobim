import { describe, expect, it, vi } from "vitest";
import { IssueListController, type IssueItem } from "./issue-list-controller.js";

const P = "11111111-1111-4111-8111-111111111111";
const Q = "22222222-2222-4222-8222-222222222222";
const U = "33333333-3333-4333-8333-333333333333";

const issue = (id: string, projectId = P): IssueItem => ({
  id,
  projectId,
  revision: 1,
  status: "OPEN",
  title: id,
  assigneeId: U,
  source: { kind: "GENERAL" },
  createdAt: "2026-10-18T23:30:00Z",
});
const ok = (items: IssueItem[], nextCursor: string | null = null) => ({ result: { items, nextCursor } });

function setup(projectId = P, userId: string | null = U) {
  const listIssues = vi.fn();
  const c = new IssueListController({ shared: { listIssues, getIssue: vi.fn() } }, projectId, userId);
  return { c, listIssues };
}

describe("IssueListController", () => {
  it("loads with projectId, limit 50 and no cursor, then echoes nextCursor", async () => {
    const { c, listIssues } = setup();
    listIssues.mockResolvedValueOnce(ok([issue("a")], "cur=="));
    listIssues.mockResolvedValueOnce(ok([issue("b")]));
    await c.load();
    await c.loadMore();
    expect(listIssues.mock.calls[0]![0]).toEqual({ path: { projectId: P }, query: { limit: 50 } });
    expect(listIssues.mock.calls[1]![0]).toEqual({ path: { projectId: P }, query: { limit: 50, cursor: "cur==" } });
    expect(c.getState().list.items.map((i) => i.id)).toEqual(["a", "b"]);
  });

  it("MINE sends assigneeId = userId", async () => {
    const { c, listIssues } = setup();
    listIssues.mockResolvedValue(ok([]));
    await c.setView("MINE");
    expect(listIssues.mock.calls[0]![0].query).toEqual({ assigneeId: U, limit: 50 });
  });

  it("MINE with null userId is disabled and sends nothing", async () => {
    const { c, listIssues } = setup(P, null);
    expect(c.canSelect("MINE")).toBe(false);
    await c.setView("MINE");
    expect(listIssues).not.toHaveBeenCalled();
    expect(c.getState().view).toBe("ALL");
  });

  it("unsupported views are not selectable", async () => {
    const { c, listIssues } = setup();
    await c.setView("CREATED");
    expect(listIssues).not.toHaveBeenCalled();
  });

  it("overdue toggle sends overdue:true and drops the cursor", async () => {
    const { c, listIssues } = setup();
    listIssues.mockResolvedValue(ok([issue("a")], "cur"));
    await c.load();
    await c.setFilters({ overdue: true });
    const q = listIssues.mock.calls[1]![0].query;
    expect(q).toEqual({ overdue: true, limit: 50 });
    await c.setFilters({ overdue: false });
    expect(listIssues.mock.calls[2]![0].query).toEqual({ limit: 50 });
  });

  it("shows a field error and sends no request for a too-long search", async () => {
    const { c, listIssues } = setup();
    await c.setFilters({ q: "x".repeat(201) });
    expect(listIssues).not.toHaveBeenCalled();
    expect(c.getState().fieldError).toBe("SEARCH_TOO_LONG");
  });

  it("blocks load-more while a field error is active and restarts after correction", async () => {
    const { c, listIssues } = setup();
    listIssues.mockResolvedValue(ok([issue("a")], "old-cursor"));
    await c.load();
    await c.setFilters({ q: "x".repeat(201) });
    await c.loadMore();
    expect(listIssues).toHaveBeenCalledTimes(1);
    await c.setFilters({ q: "wall" });
    expect(c.getState().fieldError).toBeNull();
    expect(listIssues.mock.lastCall?.[0]).toEqual({ path: { projectId: P }, query: { q: "wall", limit: 50 } });
  });

  it("reports a view conflict without sending a request", async () => {
    const { c, listIssues } = setup();
    listIssues.mockResolvedValue(ok([]));
    await c.setFilters({ assigneeId: Q });
    await c.setView("MINE");
    expect(c.getState().fieldError).toBe("VIEW_CONFLICT");
    expect(listIssues).toHaveBeenCalledTimes(1);
  });

  it("discards a late page after dispose (project switch) and foreign-project items", async () => {
    const { c, listIssues } = setup();
    let resolve!: (v: unknown) => void;
    listIssues.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    const pending = c.load();
    c.dispose();
    resolve(ok([issue("late")]));
    await pending;
    expect(c.getState().list.items).toEqual([]);

    const q = setup(Q);
    q.listIssues.mockResolvedValueOnce(ok([issue("p-item", P), issue("q-item", Q)]));
    await q.c.load();
    expect(q.c.getState().list.items.map((i) => i.id)).toEqual(["q-item"]);
  });
});
