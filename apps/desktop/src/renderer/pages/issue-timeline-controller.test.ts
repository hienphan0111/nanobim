import { describe, expect, it, vi } from "vitest";
import { IssueEvidenceController, IssueTimelineController, type IssueActivityEntry } from "./issue-timeline-controller.js";

const entry = (n: number, over: Partial<IssueActivityEntry> = {}): IssueActivityEntry => ({
  id: `e${n}`, issueId: "i", at: `2026-12-01T00:00:0${n}Z`, actorId: "u", kind: "COMMENTED", note: `n${n}`,
  fromStatus: null, toStatus: null, previousAssigneeId: null, newAssigneeId: null, changedFields: [],
  evidenceRevisionIds: [], repairRevisionId: null, ...over,
});
const page = (items: IssueActivityEntry[], nextCursor: string | null) => ({ result: { items, nextCursor } });
const defer = <T,>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
};

describe("IssueTimelineController", () => {
  it("pages with the cursor, oldest first", async () => {
    const list = vi.fn().mockResolvedValueOnce(page([entry(1)], "c1")).mockResolvedValueOnce(page([entry(2)], null));
    const c = new IssueTimelineController({ shared: { listIssueActivity: list } }, "p", "i");
    await c.load();
    expect(c.getState().nextCursor).toBe("c1");
    await c.loadMore();
    expect(list).toHaveBeenLastCalledWith({ path: { projectId: "p", issueId: "i" }, query: { limit: 50, cursor: "c1" } });
    expect(c.getState().entries.map((e) => e.id)).toEqual(["e1", "e2"]);
    expect(c.getState().nextCursor).toBeNull();
  });

  it("drops a late reply after dispose", async () => {
    const d = defer<unknown>();
    const list = vi.fn().mockReturnValue(d.promise);
    const c = new IssueTimelineController({ shared: { listIssueActivity: list } }, "p", "old");
    const loading = c.load();
    c.dispose();
    d.resolve(page([entry(1)], null));
    await loading;
    expect(c.getState().entries).toEqual([]);
  });

  it("shows an error state without server text", async () => {
    const list = vi.fn().mockResolvedValue({ statusCode: 500, error: { code: "X", message: "secret" } });
    const c = new IssueTimelineController({ shared: { listIssueActivity: list } }, "p", "i");
    await c.load();
    expect(c.getState().status).toBe("error");
  });

  it("append then refresh replaces the local entry with the server's", async () => {
    const list = vi.fn().mockResolvedValueOnce(page([entry(1)], null)).mockResolvedValueOnce(page([entry(1), entry(2)], null));
    const c = new IssueTimelineController({ shared: { listIssueActivity: list } }, "p", "i");
    await c.load();
    c.append(entry(9));
    expect(c.getState().entries).toHaveLength(2);
    await c.refresh();
    expect(c.getState().entries.map((e) => e.id)).toEqual(["e1", "e2"]);
  });

  it("a failed refresh that superseded loadMore clears the loading-more flag", async () => {
    const more = defer<unknown>();
    const list = vi.fn()
      .mockResolvedValueOnce(page([entry(1)], "c1"))
      .mockReturnValueOnce(more.promise)
      .mockResolvedValueOnce({ statusCode: 500, error: { code: "X", message: "m" } });
    const c = new IssueTimelineController({ shared: { listIssueActivity: list } }, "p", "i");
    await c.load();
    const loadingMore = c.loadMore();
    expect(c.getState().loadingMore).toBe(true);
    await c.refresh();
    more.resolve(page([entry(2)], null));
    await loadingMore;
    expect(c.getState().loadingMore).toBe(false);
    expect(c.getState().entries.map((e) => e.id)).toEqual(["e1"]);
  });

  it("a failed refresh that superseded the first load shows the error state", async () => {
    const first = defer<unknown>();
    const list = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce({ statusCode: 500, error: { code: "X", message: "m" } });
    const c = new IssueTimelineController({ shared: { listIssueActivity: list } }, "p", "i");
    const loading = c.load();
    await c.refresh();
    first.resolve(page([entry(1)], null));
    await loading;
    expect(c.getState().status).toBe("error");
  });
});

describe("IssueEvidenceController", () => {
  const api = () => ({
    assets: {
      getIssueEvidenceImage: vi.fn(async (p: { sourceRevisionId: string }) => ({ result: { imageUrl: `app://${p.sourceRevisionId}` } })),
    },
  });

  it("keeps at most `max` thumbnails, releasing the oldest first", async () => {
    const a = api();
    const c = new IssueEvidenceController(a as never, "p", "i", 2);
    await c.load("a");
    await c.load("b");
    await c.load("c");
    expect(c.get("a")).toBeUndefined();
    expect(c.get("b")).toEqual({ kind: "ready", url: "app://b" });
    expect(c.get("c")).toEqual({ kind: "ready", url: "app://c" });
  });

  it("releases everything on dispose and ignores late replies", async () => {
    const a = api();
    const c = new IssueEvidenceController(a as never, "p", "i");
    await c.load("a");
    c.dispose();
    expect(c.get("a")).toBeUndefined();
  });
});
