import { describe, expect, it, vi } from "vitest";
import { KeysetListController, type KeysetFrame } from "./keyset-list.js";

type Item = { id: string };
const page = (ids: string[], nextCursor: string | null): KeysetFrame<Item> => ({
  result: { items: ids.map((id) => ({ id })), nextCursor },
});
const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

function setup(max?: number) {
  const fetchPage = vi.fn<(p: { cursor: string | null }) => Promise<KeysetFrame<Item>>>();
  const c = new KeysetListController<Item, { cursor: string | null }>(fetchPage, (cursor) => ({ cursor }), max);
  return { c, fetchPage };
}

describe("KeysetListController", () => {
  it("sends the server cursor verbatim and nothing after the end", async () => {
    const { c, fetchPage } = setup();
    fetchPage.mockResolvedValueOnce(page(["a"], "opaque=="));
    fetchPage.mockResolvedValueOnce(page(["b"], null));
    await c.reload();
    await c.loadMore();
    expect(fetchPage.mock.calls.map((x) => x[0])).toEqual([{ cursor: null }, { cursor: "opaque==" }]);
    expect(c.getState().exhausted).toBe(true);
    await c.loadMore();
    expect(fetchPage).toHaveBeenCalledTimes(2);
  });

  it("treats an empty cursor as the end", async () => {
    const { c, fetchPage } = setup();
    fetchPage.mockResolvedValueOnce(page(["a"], ""));
    await c.reload();
    await c.loadMore();
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(c.getState().exhausted).toBe(true);
  });

  it("ignores a late loadMore page after reload", async () => {
    const { c, fetchPage } = setup();
    fetchPage.mockResolvedValueOnce(page(["a"], "c1"));
    await c.reload();
    const late = deferred<KeysetFrame<Item>>();
    fetchPage.mockReturnValueOnce(late.promise);
    const more = c.loadMore();
    fetchPage.mockResolvedValueOnce(page(["z"], null));
    await c.reload();
    late.resolve(page(["b"], "c2"));
    await more;
    expect(c.getState().items).toEqual([{ id: "z" }]);
    expect(c.getState().exhausted).toBe(true);
  });

  it("coalesces overlapping loadMore calls", async () => {
    const { c, fetchPage } = setup();
    fetchPage.mockResolvedValueOnce(page(["a"], "c1"));
    await c.reload();
    const d = deferred<KeysetFrame<Item>>();
    fetchPage.mockReturnValueOnce(d.promise);
    const p1 = c.loadMore();
    const p2 = c.loadMore();
    d.resolve(page(["b"], null));
    await Promise.all([p1, p2]);
    expect(fetchPage).toHaveBeenCalledTimes(2);
  });

  it("dedupes by id across pages, first occurrence wins", async () => {
    const { c, fetchPage } = setup();
    fetchPage.mockResolvedValueOnce({ result: { items: [{ id: "a", v: 1 } as Item], nextCursor: "c" } });
    fetchPage.mockResolvedValueOnce({ result: { items: [{ id: "a", v: 2 } as Item, { id: "b" }], nextCursor: null } });
    await c.reload();
    await c.loadMore();
    expect(c.getState().items).toEqual([{ id: "a", v: 1 }, { id: "b" }]);
  });

  it("keeps items on a transient error and clears them on an invalid cursor", async () => {
    const { c, fetchPage } = setup();
    fetchPage.mockResolvedValueOnce(page(["a"], "c1"));
    await c.reload();
    fetchPage.mockResolvedValueOnce({ error: { code: "INTERNAL" } });
    await c.loadMore();
    expect(c.getState().items).toEqual([{ id: "a" }]);
    expect(c.getState().error).toBe("INTERNAL");
    fetchPage.mockResolvedValueOnce({ error: { code: "INVALID_CURSOR" } });
    await c.loadMore();
    expect(c.getState().items).toEqual([]);
    expect(c.getState().error).toBe("INVALID_CURSOR");
    await c.loadMore();
    expect(fetchPage).toHaveBeenCalledTimes(3);
    fetchPage.mockResolvedValueOnce(page(["n"], null));
    await c.reload();
    expect(c.getState().items).toEqual([{ id: "n" }]);
    expect(c.getState().error).toBeNull();
  });

  it("reports a thrown fetch as an error", async () => {
    const { c, fetchPage } = setup();
    fetchPage.mockRejectedValueOnce(new Error("x"));
    await c.reload();
    expect(c.getState()).toMatchObject({ error: "INTERNAL", loading: false });
  });

  it("requires reload after a 422 frame regardless of its error code", async () => {
    const { c, fetchPage } = setup();
    fetchPage.mockResolvedValueOnce(page(["a"], "c1"));
    await c.reload();
    const rejected = { statusCode: 422, error: { code: "VALIDATION_FAILED" } };
    fetchPage.mockResolvedValueOnce(rejected);
    await c.loadMore();
    expect(c.getState()).toMatchObject({ items: [], nextCursor: null, error: "VALIDATION_FAILED", loading: false });
    await c.loadMore();
    expect(fetchPage).toHaveBeenCalledTimes(2);
    fetchPage.mockResolvedValueOnce(page(["b"], null));
    await c.reload();
    expect(c.getState().items).toEqual([{ id: "b" }]);
  });

  it("makes no state change or listener call after dispose", async () => {
    const { c, fetchPage } = setup();
    const d = deferred<KeysetFrame<Item>>();
    fetchPage.mockReturnValueOnce(d.promise);
    const l = vi.fn();
    c.subscribe(l);
    const p = c.reload();
    c.dispose();
    l.mockClear();
    const before = c.getState();
    d.resolve(page(["a"], null));
    await p;
    expect(c.getState()).toBe(before);
    expect(l).not.toHaveBeenCalled();
  });

  it("disables loadMore at the item cap and shows the refine-filters notice", async () => {
    const { c, fetchPage } = setup(2);
    fetchPage.mockResolvedValueOnce(page(["a", "b"], "c1"));
    await c.reload();
    const s = c.getState();
    expect(s.exhausted).toBe(false);
    expect(s.capped).toBe(true);
    expect(s.notice).toContain("tinh chỉnh bộ lọc");
    await c.loadMore();
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  it.each(["c2", null, ""])("bounds a page crossing the cap with nextCursor %s", async (nextCursor) => {
    const { c, fetchPage } = setup(3);
    fetchPage.mockResolvedValueOnce(page(["a", "b"], "c1"));
    fetchPage.mockResolvedValueOnce(page(["b", "c", "d"], nextCursor));
    await c.reload();
    await c.loadMore();
    expect(c.getState()).toMatchObject({ items: [{ id: "a" }, { id: "b" }, { id: "c" }], capped: true, exhausted: false });
    expect(c.getState().notice).toContain("tinh chỉnh bộ lọc");
    await c.loadMore();
    expect(fetchPage).toHaveBeenCalledTimes(2);
    fetchPage.mockResolvedValueOnce(page(["z"], null));
    await c.reload();
    expect(c.getState()).toMatchObject({ items: [{ id: "z" }], capped: false, exhausted: true, notice: null });
  });

  it("marks a complete list as capped when prepend drops a row", async () => {
    const { c, fetchPage } = setup(2);
    fetchPage.mockResolvedValueOnce(page(["a", "b"], null));
    await c.reload();
    c.prepend({ id: "b" });
    expect(c.getState()).toMatchObject({ items: [{ id: "b" }, { id: "a" }], capped: false, exhausted: true, notice: null });
    c.prepend({ id: "n" });
    expect(c.getState()).toMatchObject({ items: [{ id: "n" }, { id: "b" }], capped: true, exhausted: false });
    expect(c.getState().notice).toContain("tinh chỉnh bộ lọc");
    await c.loadMore();
    expect(fetchPage).toHaveBeenCalledTimes(1);
    fetchPage.mockResolvedValueOnce(page(["n"], null));
    await c.reload();
    expect(c.getState()).toMatchObject({ capped: false, exhausted: true, notice: null });
  });

  it("marks a paginated list as capped when prepend fills the remaining slot", async () => {
    const { c, fetchPage } = setup(2);
    fetchPage.mockResolvedValueOnce(page(["a"], "c1"));
    await c.reload();
    c.prepend({ id: "n" });
    expect(c.getState()).toMatchObject({ items: [{ id: "n" }, { id: "a" }], capped: true, exhausted: false });
    expect(c.getState().notice).toContain("tinh chỉnh bộ lọc");
    await c.loadMore();
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  it.each([0, -1, 1.5, 2001, Infinity, NaN])("rejects an invalid item limit %s", (maxItems) => {
    expect(() => setup(maxItems)).toThrow(RangeError);
  });
});
