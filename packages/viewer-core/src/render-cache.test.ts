import { describe, expect, it, vi } from "vitest";
import { PageRenderCache, RenderScheduler, renderKey } from "./render-cache.js";

describe("PageRenderCache", () => {
  it("evicts least recently used entries beyond budget and fires onEvict", () => {
    const onEvict = vi.fn();
    const cache = new PageRenderCache<string>({ budgetBytes: 100, onEvict });
    cache.set("a", "A", 40);
    cache.set("b", "B", 40);
    cache.get("a");
    cache.set("c", "C", 40);
    expect(onEvict).toHaveBeenCalledWith("b", "B");
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBe("A");
    expect(cache.stats()).toMatchObject({ entries: 2, bytes: 80, evictions: 1, hits: 2, misses: 1 });
  });

  it("rejects oversized items without evicting others", () => {
    const onEvict = vi.fn();
    const cache = new PageRenderCache<string>({ budgetBytes: 100, onEvict });
    cache.set("a", "A", 50);
    expect(cache.set("big", "X", 101)).toBe(false);
    expect(onEvict).not.toHaveBeenCalled();
    expect(cache.stats()).toMatchObject({ entries: 1, bytes: 50 });
  });

  it("replaces an existing key and keeps byte accounting", () => {
    const cache = new PageRenderCache<string>({ budgetBytes: 100 });
    cache.set("a", "A", 60);
    cache.set("a", "A2", 30);
    expect(cache.stats()).toMatchObject({ entries: 1, bytes: 30 });
  });

  it("clear evicts everything via onEvict", () => {
    const onEvict = vi.fn();
    const cache = new PageRenderCache<string>({ budgetBytes: 100, onEvict });
    cache.set("a", "A", 10);
    cache.set("b", "B", 10);
    cache.clear();
    expect(onEvict).toHaveBeenCalledTimes(2);
    expect(cache.stats().bytes).toBe(0);
  });
});

describe("RenderScheduler", () => {
  const setup = () => {
    const cache = new PageRenderCache<string>({ budgetBytes: 1000 });
    return { cache, scheduler: new RenderScheduler<string>(cache, (v) => v.length) };
  };
  const deferred = () => {
    let resolve!: (v: string) => void;
    const promise = new Promise<string>((r) => (resolve = r));
    return { promise, resolve };
  };

  it("aborts a superseded render and does not cache its result", async () => {
    const { cache, scheduler } = setup();
    const first = deferred();
    let signal!: AbortSignal;
    const p1 = scheduler.request(renderKey("rev1", 0, 1), (s) => ((signal = s), first.promise));
    const p2 = scheduler.request(renderKey("rev1", 0, 2), async () => "new");
    expect(signal.aborted).toBe(true);
    first.resolve("old");
    expect(await p1).toBeUndefined();
    expect(await p2).toBe("new");
    expect(cache.get("rev1:0:1")).toBeUndefined();
    expect(cache.get("rev1:0:2")).toBe("new");
  });

  it("cancelAllExcept aborts only off-screen pages", async () => {
    const { scheduler } = setup();
    const signals: Record<number, AbortSignal> = {};
    const d = [0, 1, 2].map(() => deferred());
    const ps = [0, 1, 2].map((i) =>
      scheduler.request(renderKey("rev1", i, 1), (s) => ((signals[i] = s), d[i]!.promise)),
    );
    scheduler.cancelAllExcept([1]);
    expect(signals[0]!.aborted).toBe(true);
    expect(signals[1]!.aborted).toBe(false);
    expect(signals[2]!.aborted).toBe(true);
    d.forEach((x) => x.resolve("x"));
    expect(await Promise.all(ps)).toEqual([undefined, "x", undefined]);
  });

  it("aborts an in-flight scale on a cache hit and can restart it before it settles", async () => {
    const { cache, scheduler } = setup();
    const cachedKey = renderKey("rev1", 0, 1);
    const pendingKey = renderKey("rev1", 0, 2);
    cache.set(cachedKey, "cached", 6);
    const old = deferred();
    let signal!: AbortSignal;
    const stale = scheduler.request(pendingKey, (s) => ((signal = s), old.promise));
    const unusedRender = vi.fn(async () => "unused");

    expect(await scheduler.request(cachedKey, unusedRender)).toBe("cached");
    expect(unusedRender).not.toHaveBeenCalled();
    expect(signal.aborted).toBe(true);

    const next = deferred();
    const render = vi.fn(() => next.promise);
    const restarted = scheduler.request(pendingKey, render);
    expect(render).toHaveBeenCalledTimes(1);
    old.resolve("stale");
    expect(await stale).toBeUndefined();
    expect(cache.get(pendingKey)).toBeUndefined();
    expect(scheduler.request(pendingKey, render)).toBe(restarted);
    expect(render).toHaveBeenCalledTimes(1);
    next.resolve("fresh");
    expect(await restarted).toBe("fresh");
    expect(cache.get(pendingKey)).toBe("fresh");
  });

  it("suppresses abort rejections without removing the replacement render", async () => {
    const { cache, scheduler } = setup();
    const stale = scheduler.request("rev1:0:1", (signal) => new Promise<string>((_, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }));
    const next = deferred();
    const render = vi.fn(() => next.promise);
    const live = scheduler.request("rev1:0:2", render);
    expect(await stale).toBeUndefined();
    expect(scheduler.request("rev1:0:2", render)).toBe(live);
    expect(render).toHaveBeenCalledTimes(1);
    next.resolve("fresh");
    expect(await live).toBe("fresh");
    expect(cache.get("rev1:0:1")).toBeUndefined();
  });

  it("keeps renders for different document revisions independent", async () => {
    const { scheduler } = setup();
    const first = deferred();
    let signal!: AbortSignal;
    const p1 = scheduler.request(renderKey("doc:rev1", 0, 1), (s) => ((signal = s), first.promise));
    expect(await scheduler.request(renderKey("doc:rev2", 0, 2), async () => "second")).toBe("second");
    expect(signal.aborted).toBe(false);
    first.resolve("first");
    expect(await p1).toBe("first");
  });

  it("serves cache hits and propagates errors from live renders", async () => {
    const { cache, scheduler } = setup();
    cache.set("rev1:0:1", "cached", 6);
    expect(await scheduler.request("rev1:0:1", async () => "fresh")).toBe("cached");
    await expect(scheduler.request("rev1:1:1", async () => { throw new Error("boom"); })).rejects.toThrow("boom");
  });
});
