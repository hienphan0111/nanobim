import { describe, expect, it, vi } from "vitest";
import { HistoryController, type AuditItem } from "./history-controller.js";

const P = "11111111-1111-4111-8111-111111111111";
const Q = "22222222-2222-4222-8222-222222222222";

const ev = (id: string, projectId = P): AuditItem => ({
  id,
  projectId,
  actorId: Q,
  action: "issue.create",
  entityId: Q,
  entityRevision: 1,
  outcome: "SUCCESS",
  correlationId: Q,
  occurredAt: "2026-10-19T17:30:00Z",
});
const ok = (items: AuditItem[], nextCursor: string | null = null) => ({ result: { items, nextCursor } });

function setup(projectId = P) {
  const readAudit = vi.fn();
  const c = new HistoryController({ shared: { readAudit } }, projectId);
  return { c, readAudit };
}

describe("HistoryController", () => {
  it("sends limit 50, echoes nextCursor verbatim and hides it at null", async () => {
    const { c, readAudit } = setup();
    readAudit.mockResolvedValueOnce(ok([ev("a")], "cur=="));
    readAudit.mockResolvedValueOnce(ok([ev("b")]));
    await c.load();
    await c.loadMore();
    expect(readAudit.mock.calls[0]![0]).toEqual({ path: { projectId: P }, query: { limit: 50 } });
    expect(readAudit.mock.calls[1]![0]).toEqual({ path: { projectId: P }, query: { limit: 50, cursor: "cur==" } });
    expect(c.getState().list.nextCursor).toBeNull();
  });

  it("restarts from the first page when q changes", async () => {
    const { c, readAudit } = setup();
    readAudit.mockResolvedValue(ok([ev("a")], "cur"));
    await c.load();
    await c.setSearch("login");
    expect(readAudit.mock.calls[1]![0].query).toEqual({ limit: 50, q: "login" });
  });

  it("rejects q over 200 characters without a request", async () => {
    const { c, readAudit } = setup();
    await c.setSearch("x".repeat(201));
    expect(readAudit).not.toHaveBeenCalled();
    expect(c.getState().searchTooLong).toBe(true);
    await c.setSearch("x".repeat(200));
    expect(readAudit).toHaveBeenCalledTimes(1);
    expect(c.getState().searchTooLong).toBe(false);
  });

  it("discards a late page after a new search", async () => {
    const { c, readAudit } = setup();
    let resolveOld!: (v: unknown) => void;
    readAudit.mockReturnValueOnce(new Promise((r) => (resolveOld = r)));
    readAudit.mockResolvedValueOnce(ok([ev("new")]));
    const first = c.load();
    await c.setSearch("n");
    resolveOld(ok([ev("old")]));
    await first;
    expect(c.getState().list.items.map((i) => i.id)).toEqual(["new"]);
  });

  it("discards a late page after dispose", async () => {
    const { c, readAudit } = setup();
    let resolveOld!: (v: unknown) => void;
    readAudit.mockReturnValueOnce(new Promise((r) => (resolveOld = r)));
    const first = c.load();
    c.dispose();
    resolveOld(ok([ev("old")]));
    await first;
    expect(c.getState().list.items).toEqual([]);
  });

  it("drops other-project items and logs without content", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { c, readAudit } = setup();
    readAudit.mockResolvedValue(ok([ev("a"), ev("b", Q)]));
    await c.load();
    expect(c.getState().list.items.map((i) => i.id)).toEqual(["a"]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("issue.create");
    warn.mockRestore();
  });

  it("422 empties the list, offers reload and does not retry", async () => {
    const { c, readAudit } = setup();
    readAudit.mockResolvedValueOnce(ok([ev("a")], "cur"));
    readAudit.mockResolvedValueOnce({ statusCode: 422, error: { code: "INVALID_CURSOR" } });
    await c.load();
    await c.loadMore();
    expect(c.getState().list.error).toBe("INVALID_CURSOR");
    expect(readAudit).toHaveBeenCalledTimes(2);
    readAudit.mockResolvedValueOnce(ok([ev("z")]));
    await c.reload();
    expect(readAudit.mock.calls[2]![0].query).toEqual({ limit: 50 });
  });
});
