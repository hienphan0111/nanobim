import { describe, expect, it, vi } from "vitest";
import { BasisVersionsController, type BasisVersionItem } from "./basis-versions-controller.js";

const P = "11111111-1111-4111-8111-111111111111";
const Q = "22222222-2222-4222-8222-222222222222";

const basis = (id: string, projectId = P): BasisVersionItem => ({
  id, projectId, sequence: 1, state: "IN_REVIEW", sourceRevisionIds: [P], assumptions: null,
  effectiveDate: "2026-01-01", createdBy: P, createdAt: "2026-01-01T00:00:00Z", revision: 1, etag: `etag-${id}`,
});
const ok = (items: BasisVersionItem[], nextCursor: string | null = null) => ({ result: { items, nextCursor } });

function setup() {
  const listBasisVersions = vi.fn();
  const c = new BasisVersionsController({ shared: { listBasisVersions } }, P);
  return { c, listBasisVersions };
}

describe("BasisVersionsController", () => {
  it("sends limit 50 first, passes nextCursor verbatim, appends, null ends the list", async () => {
    const { c, listBasisVersions } = setup();
    listBasisVersions.mockResolvedValueOnce(ok([basis("a")], "cur=="));
    listBasisVersions.mockResolvedValueOnce(ok([basis("b")]));
    await c.load();
    await c.loadMore();
    expect(listBasisVersions.mock.calls[0]![0]).toEqual({ path: { projectId: P }, query: { limit: 50 } });
    expect(listBasisVersions.mock.calls[1]![0]).toEqual({ path: { projectId: P }, query: { limit: 50, cursor: "cur==" } });
    expect(c.getState().items.map((i) => i.id)).toEqual(["a", "b"]);
    expect(c.getState().nextCursor).toBeNull();
    await c.loadMore();
    expect(listBasisVersions).toHaveBeenCalledTimes(2);
  });

  it("keeps each item's own etag and drops items from another project", async () => {
    const { c, listBasisVersions } = setup();
    listBasisVersions.mockResolvedValue(ok([basis("a"), basis("x", Q), basis("b")]));
    await c.load();
    expect(c.getState().items.map((i) => [i.id, i.etag])).toEqual([["a", "etag-a"], ["b", "etag-b"]]);
  });

  it("prepend puts an item first without duplicating, and ignores another project's item", async () => {
    const { c, listBasisVersions } = setup();
    listBasisVersions.mockResolvedValue(ok([basis("a"), basis("b")]));
    await c.load();
    c.prepend(basis("n"));
    c.prepend({ ...basis("b"), state: "APPROVED_ACTIVE" });
    c.prepend(basis("x", Q));
    expect(c.getState().items.map((i) => i.id)).toEqual(["b", "n", "a"]);
    expect(c.getState().items[0]!.state).toBe("APPROVED_ACTIVE");
  });

  it("discards a late page after dispose", async () => {
    const { c, listBasisVersions } = setup();
    let resolve!: (v: ReturnType<typeof ok>) => void;
    listBasisVersions.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    const p = c.load();
    c.dispose();
    resolve(ok([basis("a")]));
    await p;
    expect(c.getState().items).toEqual([]);
  });

  it("reload restarts without a cursor after a 422", async () => {
    const { c, listBasisVersions } = setup();
    listBasisVersions.mockResolvedValueOnce(ok([basis("a")], "cur"));
    await c.load();
    listBasisVersions.mockResolvedValueOnce({ statusCode: 422, error: { code: "INVALID_CURSOR" } });
    await c.loadMore();
    expect(c.getState().error).toBe("INVALID_CURSOR");
    listBasisVersions.mockResolvedValueOnce(ok([basis("b")]));
    await c.reload();
    expect(listBasisVersions.mock.lastCall![0]).toEqual({ path: { projectId: P }, query: { limit: 50 } });
    expect(c.getState().items.map((i) => i.id)).toEqual(["b"]);
  });
});
