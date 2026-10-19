import { describe, expect, it, vi } from "vitest";
import { ProjectModelsController, type ModelItem } from "./project-models-controller.js";

const P = "11111111-1111-4111-8111-111111111111";
const Q = "22222222-2222-4222-8222-222222222222";

const model = (id: string, projectId = P): ModelItem => ({
  id,
  projectId,
  documentKey: id,
  identityKind: "CENTRAL",
  displayName: id,
  state: "MATCHED",
  revision: 1,
});
const ok = (items: ModelItem[], nextCursor: string | null = null) => ({ result: { items, nextCursor } });

function setup(projectId = P) {
  const listModels = vi.fn();
  const c = new ProjectModelsController({ shared: { listModels } }, projectId);
  return { c, listModels };
}

describe("ProjectModelsController", () => {
  it("sends limit 50 first, passes nextCursor verbatim, null ends the list", async () => {
    const { c, listModels } = setup();
    listModels.mockResolvedValueOnce(ok([model("a")], "cur=="));
    listModels.mockResolvedValueOnce(ok([model("b")]));
    await c.load();
    await c.loadMore();
    expect(listModels.mock.calls[0]![0]).toEqual({ path: { projectId: P }, query: { limit: 50 } });
    expect(listModels.mock.calls[1]![0]).toEqual({ path: { projectId: P }, query: { limit: 50, cursor: "cur==" } });
    expect(c.getState().list.exhausted).toBe(true);
    await c.loadMore();
    expect(listModels).toHaveBeenCalledTimes(2);
  });

  it("drops items of another project", async () => {
    const { c, listModels } = setup();
    listModels.mockResolvedValue(ok([model("a"), model("x", Q)]));
    await c.load();
    expect(c.getState().list.items.map((d) => d.id)).toEqual(["a"]);
  });

  it("discards a late page after dispose (project switch)", async () => {
    const { c, listModels } = setup();
    let resolve!: (v: unknown) => void;
    listModels.mockReturnValue(new Promise((r) => (resolve = r)));
    const p = c.load();
    c.dispose();
    resolve(ok([model("a")]));
    await p;
    expect(c.getState().list.items).toEqual([]);
  });

  it("trims search, accepts 200 characters, and blocks every request above the limit", async () => {
    const { c, listModels } = setup();
    listModels.mockResolvedValue(ok([]));
    await c.setSearch("  abc  ");
    expect(listModels.mock.calls[0]![0].query).toEqual({ limit: 50, q: "abc" });
    await c.setSearch("x".repeat(200));
    expect(listModels.mock.lastCall?.[0].query).toEqual({ limit: 50, q: "x".repeat(200) });
    await c.setSearch("x".repeat(201));
    await c.load();
    await c.reload();
    await c.loadMore();
    expect(listModels).toHaveBeenCalledTimes(2);
    expect(c.getState().searchTooLong).toBe(true);
    await c.setSearch("   ");
    expect(c.getState().searchTooLong).toBe(false);
    expect(listModels.mock.lastCall?.[0].query).toEqual({ limit: 50 });
  });

  it("422 clears the list and reload recovers", async () => {
    const { c, listModels } = setup();
    listModels.mockResolvedValueOnce(ok([model("a")], "c"));
    listModels.mockResolvedValueOnce({ statusCode: 422, error: { code: "INVALID_CURSOR" } });
    listModels.mockResolvedValueOnce(ok([model("a")]));
    await c.load();
    await c.loadMore();
    expect(c.getState().list.error).toBe("INVALID_CURSOR");
    expect(c.getState().list.items).toEqual([]);
    expect(c.getState().list.nextCursor).toBeNull();
    await c.reload();
    expect(listModels.mock.lastCall?.[0]).toEqual({ path: { projectId: P }, query: { limit: 50 } });
    expect(c.getState().list.error).toBeNull();
    expect(c.getState().list.items).toHaveLength(1);
  });
});
