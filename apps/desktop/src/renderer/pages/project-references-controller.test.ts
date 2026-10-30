import { describe, expect, it, vi } from "vitest";
import { ProjectReferencesController, type ReferenceItem } from "./project-references-controller.js";

const P = "11111111-1111-4111-8111-111111111111";
const Q = "22222222-2222-4222-8222-222222222222";

const ref = (id: string, projectId = P): ReferenceItem => ({
  id,
  projectId,
  sourceRevisionId: P,
  code: id,
  title: id,
  category: "standard",
  ownerId: P,
  state: "DRAFT",
  revision: 1,
  etag: "e1",
});
const ok = (items: ReferenceItem[], nextCursor: string | null = null) => ({ result: { items, nextCursor } });

function setup(projectId = P) {
  const listReferences = vi.fn();
  const c = new ProjectReferencesController({ shared: { listReferences, createReference: vi.fn(), approveReference: vi.fn(), archiveReference: vi.fn(), listDocuments: vi.fn(), listMembers: vi.fn() } }, projectId);
  return { c, listReferences };
}

describe("ProjectReferencesController", () => {
  it("keeps the create notice through reloads and clears it on search or status changes", async () => {
    const { c, listReferences } = setup();
    listReferences.mockResolvedValue(ok([]));
    const pending = c.reload("đã gửi duyệt TCVN-1");
    expect(c.getState().notice).toBe("đã gửi duyệt TCVN-1");
    await pending;
    await c.reload();
    expect(c.getState().notice).toBe("đã gửi duyệt TCVN-1");
    await c.setSearch("TCVN");
    expect(c.getState().notice).toBeNull();
    await c.reload("đã gửi duyệt TCVN-2");
    await c.setStatus("IN_REVIEW");
    expect(c.getState().notice).toBeNull();
  });

  it("sends limit 50 first, passes nextCursor verbatim, null ends the list", async () => {
    const { c, listReferences } = setup();
    listReferences.mockResolvedValueOnce(ok([ref("a")], "cur=="));
    listReferences.mockResolvedValueOnce(ok([ref("b")]));
    await c.load();
    await c.loadMore();
    expect(listReferences.mock.calls[0]![0]).toEqual({ path: { projectId: P }, query: { limit: 50 } });
    expect(listReferences.mock.calls[1]![0]).toEqual({ path: { projectId: P }, query: { limit: 50, cursor: "cur==" } });
    expect(c.getState().list.exhausted).toBe(true);
    await c.loadMore();
    expect(listReferences).toHaveBeenCalledTimes(2);
  });

  it("changing status or q restarts from the first page; all omits status", async () => {
    const { c, listReferences } = setup();
    listReferences.mockResolvedValue(ok([ref("a")], "cur"));
    await c.load();
    await c.setStatus("APPROVED_ACTIVE");
    expect(listReferences.mock.lastCall![0]).toEqual({ path: { projectId: P }, query: { limit: 50, status: "APPROVED_ACTIVE" } });
    await c.loadMore();
    expect(listReferences.mock.lastCall![0].query.cursor).toBe("cur");
    await c.setSearch("  tcvn ");
    expect(listReferences.mock.lastCall![0]).toEqual({ path: { projectId: P }, query: { limit: 50, q: "tcvn", status: "APPROVED_ACTIVE" } });
    await c.setStatus("");
    expect(listReferences.mock.lastCall![0]).toEqual({ path: { projectId: P }, query: { limit: 50, q: "tcvn" } });
  });

  it("sends nothing when q is longer than 200 characters", async () => {
    const { c, listReferences } = setup();
    listReferences.mockResolvedValue(ok([]));
    await c.load();
    const calls = listReferences.mock.calls.length;
    await c.setSearch("x".repeat(201));
    await c.loadMore();
    expect(listReferences).toHaveBeenCalledTimes(calls);
    expect(c.getState().searchTooLong).toBe(true);
    await c.setSearch("x".repeat(200));
    expect(listReferences).toHaveBeenCalledTimes(calls + 1);
  });

  it("drops items from another project", async () => {
    const { c, listReferences } = setup();
    listReferences.mockResolvedValue(ok([ref("a"), ref("b", Q)]));
    await c.load();
    expect(c.getState().list.items.map((i) => i.id)).toEqual(["a"]);
  });

  it("ignores replies after dispose", async () => {
    const { c, listReferences } = setup();
    let resolve!: (v: ReturnType<typeof ok>) => void;
    listReferences.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    const p = c.load();
    c.dispose();
    resolve(ok([ref("a")]));
    await p;
    expect(c.getState().list.items).toEqual([]);
  });

  it("offers reload after a 422 which restarts without cursor", async () => {
    const { c, listReferences } = setup();
    listReferences.mockResolvedValueOnce(ok([ref("a")], "cur"));
    await c.load();
    listReferences.mockResolvedValueOnce({ statusCode: 422, error: { code: "INVALID_CURSOR" } });
    await c.loadMore();
    expect(c.getState().list.error).toBe("INVALID_CURSOR");
    listReferences.mockResolvedValueOnce(ok([ref("b")]));
    await c.reload();
    expect(listReferences.mock.lastCall![0]).toEqual({ path: { projectId: P }, query: { limit: 50 } });
    expect(c.getState().list.items.map((i) => i.id)).toEqual(["b"]);
  });
});
