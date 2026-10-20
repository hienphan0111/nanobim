import { describe, expect, it, vi } from "vitest";
import { ProjectDocumentsController, type DocumentItem } from "./project-documents-controller.js";

const P = "11111111-1111-4111-8111-111111111111";
const Q = "22222222-2222-4222-8222-222222222222";

const doc = (id: string, projectId = P): DocumentItem => ({
  id,
  projectId,
  code: id,
  name: id,
  kind: "PDF",
  sourceRevisionId: "r",
  currentRevisionId: "r",
  calcRunId: null,
  ownerId: "o",
  revision: 1,
  state: "READY",
});
const ok = (items: DocumentItem[], nextCursor: string | null = null) => ({ result: { items, nextCursor } });

function setup(projectId = P) {
  const listDocuments = vi.fn();
  const c = new ProjectDocumentsController({ shared: { listDocuments } }, projectId);
  return { c, listDocuments };
}

describe("ProjectDocumentsController", () => {
  it("sends limit 50 first, passes nextCursor verbatim, null ends the list", async () => {
    const { c, listDocuments } = setup();
    listDocuments.mockResolvedValueOnce(ok([doc("a")], "cur=="));
    listDocuments.mockResolvedValueOnce(ok([doc("b")]));
    await c.load();
    await c.loadMore();
    expect(listDocuments.mock.calls[0]![0]).toEqual({ path: { projectId: P }, query: { limit: 50 } });
    expect(listDocuments.mock.calls[1]![0]).toEqual({ path: { projectId: P }, query: { limit: 50, cursor: "cur==" } });
    expect(c.getState().list.exhausted).toBe(true);
    await c.loadMore();
    expect(listDocuments).toHaveBeenCalledTimes(2);
  });

  it("drops items of another project", async () => {
    const { c, listDocuments } = setup();
    listDocuments.mockResolvedValue(ok([doc("a"), doc("x", Q)]));
    await c.load();
    expect(c.getState().list.items.map((d) => d.id)).toEqual(["a"]);
  });

  it("discards a late page after dispose (project switch)", async () => {
    const { c, listDocuments } = setup();
    let resolve!: (v: unknown) => void;
    listDocuments.mockReturnValue(new Promise((r) => (resolve = r)));
    const p = c.load();
    c.dispose();
    resolve(ok([doc("a")]));
    await p;
    expect(c.getState().list.items).toEqual([]);
  });

  it("search sends q; over 200 chars sends nothing", async () => {
    const { c, listDocuments } = setup();
    listDocuments.mockResolvedValue(ok([]));
    await c.setSearch("abc");
    expect(listDocuments.mock.calls[0]![0].query).toEqual({ limit: 50, q: "abc" });
    await c.setSearch("x".repeat(201));
    expect(listDocuments).toHaveBeenCalledTimes(1);
    expect(c.getState().searchTooLong).toBe(true);
  });

  it("422 clears the list and reload recovers", async () => {
    const { c, listDocuments } = setup();
    listDocuments.mockResolvedValueOnce(ok([doc("a")], "c"));
    listDocuments.mockResolvedValueOnce({ statusCode: 422, error: { code: "INVALID_CURSOR" } });
    listDocuments.mockResolvedValueOnce(ok([doc("a")]));
    await c.load();
    await c.loadMore();
    expect(c.getState().list.error).toBe("INVALID_CURSOR");
    await c.reload();
    expect(c.getState().list.error).toBeNull();
    expect(c.getState().list.items).toHaveLength(1);
  });
});
