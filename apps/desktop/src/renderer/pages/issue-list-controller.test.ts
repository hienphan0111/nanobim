import { describe, expect, it, vi } from "vitest";
import { IssueListController, type IssueItem } from "./issue-list-controller.js";

const P = "11111111-1111-4111-8111-111111111111";
const Q = "22222222-2222-4222-8222-222222222222";
const U = "33333333-3333-4333-8333-333333333333";

const issue = (id: string, projectId = P): IssueItem => ({
  id,
  projectId,
  revision: 1,
  code: "ISS-1",
  allowedActions: [],
  attachmentRevisionIds: [],
  status: "OPEN",
  title: id,
  assigneeId: U,
  source: { kind: "GENERAL" },
  createdAt: "2026-10-18T23:30:00Z",
});
const ok = (items: IssueItem[], nextCursor: string | null = null) => ({ result: { items, nextCursor } });

function setup(projectId = P, userId: string | null = U) {
  const listIssues = vi.fn();
  const c = new IssueListController({ shared: { listIssues } }, projectId, userId);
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

  it("a plain load with an unknown user sends no assigneeId", async () => {
    const { c, listIssues } = setup(P, null);
    listIssues.mockResolvedValue(ok([]));
    await c.load();
    expect(listIssues.mock.calls[0]![0].query).toEqual({ limit: 50 });
  });

  it("CREATED sends createdBy and AWAITING_MY_REVIEW sends awaitingMyReview", async () => {
    const { c, listIssues } = setup();
    listIssues.mockResolvedValue(ok([]));
    await c.setView("CREATED");
    expect(listIssues.mock.lastCall![0].query).toEqual({ createdBy: U, limit: 50 });
    await c.setView("AWAITING_MY_REVIEW");
    expect(listIssues.mock.lastCall![0].query).toEqual({ awaitingMyReview: true, limit: 50 });
  });

  it("CREATED and AWAITING_MY_REVIEW are disabled without a userId", async () => {
    const { c, listIssues } = setup(P, null);
    expect(c.canSelect("CREATED")).toBe(false);
    expect(c.canSelect("AWAITING_MY_REVIEW")).toBe(false);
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

  describe("counts and export", () => {
    const counts = { open: 4, assignedToMe: 2, awaitingMyReview: 1, overdue: 3, asOf: "2026-11-29T00:00:00Z" };
    function setupAll() {
      const listIssues = vi.fn().mockResolvedValue(ok([]));
      const getIssueCounts = vi.fn();
      const exportIssues = vi.fn();
      const c = new IssueListController({ shared: { listIssues, getIssueCounts }, assets: { exportIssues } }, P, U);
      return { c, listIssues, getIssueCounts, exportIssues };
    }

    it("load fetches counts once; failure leaves no numbers", async () => {
      const { c, getIssueCounts } = setupAll();
      getIssueCounts.mockResolvedValueOnce({ statusCode: 500, error: { code: "INTERNAL" } });
      await c.load();
      expect(getIssueCounts).toHaveBeenCalledTimes(1);
      expect(getIssueCounts).toHaveBeenCalledWith({ path: { projectId: P } });
      expect(c.getState().counts).toEqual({ status: "error", counts: null, error: "INTERNAL" });
      getIssueCounts.mockResolvedValueOnce({ result: counts });
      await c.refreshCounts();
      expect(c.getState().counts).toEqual({ status: "ready", counts, error: null });
    });

    it("drops an older counts response that arrives after a newer one", async () => {
      const { c, getIssueCounts } = setupAll();
      let resolveOld!: (v: unknown) => void;
      getIssueCounts.mockReturnValueOnce(new Promise((r) => { resolveOld = r; }));
      getIssueCounts.mockResolvedValueOnce({ result: counts });
      const old = c.refreshCounts();
      await c.refreshCounts();
      resolveOld({ result: { ...counts, open: 99 } });
      await old;
      expect(c.getState().counts).toEqual({ status: "ready", counts, error: null });
    });

    it("exports the current view and filters without cursor or limit", async () => {
      const { c, exportIssues } = setupAll();
      exportIssues.mockResolvedValue({ result: { cancelled: false, saved: true } });
      await c.setView("CREATED");
      await c.setFilters({ severity: "HIGH" });
      await c.exportCsv();
      expect(exportIssues).toHaveBeenCalledWith({ projectId: P, query: { createdBy: U, severity: "HIGH" } });
      expect(c.getState().exportState.status).toBe("saved");
    });

    it("cancel returns to idle; errors keep their code; calls do not overlap", async () => {
      const { c, exportIssues } = setupAll();
      let resolve!: (v: unknown) => void;
      exportIssues.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
      const first = c.exportCsv();
      await c.exportCsv();
      expect(exportIssues).toHaveBeenCalledTimes(1);
      expect(c.getState().exportState.status).toBe("exporting");
      resolve({ result: { cancelled: true, saved: false } });
      await first;
      expect(c.getState().exportState).toEqual({ status: "idle", error: null });
      exportIssues.mockResolvedValueOnce({ statusCode: 422, error: { code: "EXPORT_TOO_LARGE" } });
      await c.exportCsv();
      expect(c.getState().exportState).toEqual({ status: "error", error: "EXPORT_TOO_LARGE" });
    });
  });

  describe("card filters and clear all", () => {
    const withCounts = () => {
      const listIssues = vi.fn().mockResolvedValue(ok([]));
      const getIssueCounts = vi.fn().mockResolvedValue({ result: { open: 1, assignedToMe: 1, awaitingMyReview: 1, overdue: 1 } });
      const c = new IssueListController({ shared: { listIssues, getIssueCounts } }, P, U);
      return { c, listIssues, getIssueCounts };
    };
    const lastQuery = (f: ReturnType<typeof vi.fn>) => f.mock.calls.at(-1)![0].query;

    it("Đang mở sends open=true and replaces (does not merge) existing filters", async () => {
      const { c, listIssues } = withCounts();
      await c.load();
      await c.setFilters({ severity: "HIGH", assigneeId: Q });
      await c.applyCard("OPEN");
      expect(lastQuery(listIssues)).toEqual({ open: true, limit: 50 });
      expect(c.activeCard()).toBe("OPEN");
      await c.applyCard("OVERDUE");
      expect(lastQuery(listIssues)).toEqual({ overdue: true, limit: 50 });
      await c.applyCard("MINE");
      expect(lastQuery(listIssues)).toEqual({ open: true, assigneeId: U, limit: 50 });
      expect(c.activeCard()).toBe("MINE");
      await c.applyCard("AWAITING_MY_REVIEW");
      expect(lastQuery(listIssues)).toEqual({ awaitingMyReview: true, limit: 50 });
    });

    it("assignee and source filters reach the payload and counts use the same source filter", async () => {
      const { c, listIssues, getIssueCounts } = withCounts();
      await c.load();
      await c.setFilters({ assigneeId: Q, sourceKind: "MODEL" });
      expect(lastQuery(listIssues)).toEqual({ assigneeId: Q, sourceKind: "MODEL", limit: 50 });
      expect(getIssueCounts.mock.calls.at(-1)![0]).toEqual({ path: { projectId: P }, query: { sourceKind: "MODEL" } });
    });

    it("clearFilters restores the default query; hasActiveFilters tracks it", async () => {
      const { c, listIssues } = withCounts();
      await c.load();
      expect(c.hasActiveFilters()).toBe(false);
      await c.setFilters({ status: "OPEN", q: "x" });
      expect(c.hasActiveFilters()).toBe(true);
      await c.clearFilters();
      expect(lastQuery(listIssues)).toEqual({ limit: 50 });
      expect(c.hasActiveFilters()).toBe(false);
    });

    it("discards a stale reply when a filter changes while loading", async () => {
      const { c, listIssues } = withCounts();
      let resolveOld: (v: unknown) => void = () => undefined;
      listIssues.mockReturnValueOnce(new Promise((r) => { resolveOld = r; }));
      void c.load();
      listIssues.mockResolvedValueOnce(ok([issue("new")]));
      await c.applyCard("OPEN");
      resolveOld(ok([issue("old")]));
      await Promise.resolve();
      expect(c.getState().list.items.map((i) => i.id)).toEqual(["new"]);
    });
  });
});
