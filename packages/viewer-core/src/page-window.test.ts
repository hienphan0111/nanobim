import { describe, expect, it } from "vitest";
import { computePageWindow, pageAtOffset, type PageSize } from "./page-window.js";

const uniform = (n: number, height = 100): PageSize[] =>
  Array.from({ length: n }, () => ({ width: 80, height }));
const base = { devicePixelRatio: 1, scrollTop: 0, viewportHeight: 500, gap: 10, overscan: 0 };

describe("computePageWindow", () => {
  it.each([
    // zoom 1: pitch 110. Viewport [1000,1500) -> pages starting 990(10th)...
    [1, 1000, [10, 11, 12, 13, 14]],
    // zoom 1.5: height 150, pitch 160. [1000,1500): page 7 (960-1110) .. page 10 (1440-1590)
    [1.5, 1000, [7, 8, 9, 10]],
    // zoom 2: height 200, pitch 210. [1000,1500): page 5 (840-1040) .. page 8 (1470-1670)
    [2, 1000, [5, 6, 7, 8]],
  ])("uniform 100 pages at zoom %s", (zoom, scrollTop, visible) => {
    const w = computePageWindow({ ...base, pageSizes: uniform(100), zoom, scrollTop });
    expect(w.visible).toEqual(visible);
    expect(w.render).toEqual(visible);
  });

  it("computes offsets and totalHeight for mixed sizes", () => {
    const w = computePageWindow({
      ...base,
      pageSizes: [{ width: 1, height: 100 }, { width: 1, height: 300 }, { width: 1, height: 50 }],
      zoom: 1,
    });
    expect(w.offsets).toEqual([0, 110, 420]);
    expect(w.totalHeight).toBe(470);
  });

  it("snaps heights to device pixels", () => {
    const w = computePageWindow({ ...base, pageSizes: uniform(2, 101), zoom: 1.5, devicePixelRatio: 2, gap: 0 });
    expect(w.offsets).toEqual([0, 151.5]);
  });

  it("clamps overscan to the document", () => {
    const w = computePageWindow({ ...base, pageSizes: uniform(5), zoom: 1, overscan: 3, viewportHeight: 100 });
    expect(w.visible).toEqual([1]);
    expect(w.render).toEqual([1, 2, 3, 4]);
  });

  it("yields the last pages when scrolled past the end", () => {
    const w = computePageWindow({ ...base, pageSizes: uniform(5), zoom: 1, scrollTop: 99999, overscan: 2, viewportHeight: 200 });
    expect(w.visible).toEqual([4, 5]);
    expect(w.visible.at(-1)).toBe(5);
    expect(Math.max(...w.render)).toBe(5);
    expect(Math.min(...w.render)).toBeGreaterThanOrEqual(1);
  });

  it("skips a page whose bottom is above the viewport when top is in a gap", () => {
    const w = computePageWindow({ ...base, pageSizes: uniform(5), zoom: 1, scrollTop: 105, viewportHeight: 100 });
    expect(w.visible).toEqual([2]);
  });

  it("handles an empty document", () => {
    const w = computePageWindow({ ...base, pageSizes: [], zoom: 1 });
    expect(w).toEqual({ visible: [], render: [], totalHeight: 0, offsets: [] });
  });

  it.each([0, 3])("returns no pages for a viewport wholly in a gap with overscan %s", (overscan) => {
    const w = computePageWindow({ ...base, pageSizes: uniform(5), zoom: 1, scrollTop: 100, viewportHeight: 10, overscan });
    expect(w.visible).toEqual([]);
    expect(w.render).toEqual([]);
  });

  it("preserves layout but returns no pages for a zero-height viewport", () => {
    const w = computePageWindow({ ...base, pageSizes: uniform(2), zoom: 1, viewportHeight: 0, overscan: 2 });
    expect(w).toEqual({ visible: [], render: [], totalHeight: 210, offsets: [0, 110] });
  });

  it("excludes a page starting at the viewport bottom at large scroll offsets", () => {
    // Page 4001 starts at 4000 * 2400 * 2 = 19,200,000 CSS pixels.
    const w = computePageWindow({
      ...base, pageSizes: uniform(10_000, 2400), zoom: 2, gap: 0,
      scrollTop: 19_199_900, viewportHeight: 100,
    });
    expect(w.visible).toEqual([4000]);
    expect(w.render).toEqual([4000]);
  });
});

describe("pageAtOffset", () => {
  it.each([
    [-5, 1], [0, 1], [109, 1], [110, 2],
    [9_999 * 110 - 1, 9_999], [9_999 * 110, 10_000], [1e12, 10_000],
  ])("finds offset %s in 10,000 pages with logarithmic work", (y, expected) => {
    let reads = 0;
    const offsets = new Proxy(Array.from({ length: 10_000 }, (_, i) => i * 110), {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key)) reads++;
        return Reflect.get(target, key, receiver);
      },
    });
    expect(pageAtOffset(offsets, y)).toBe(expected);
    expect(reads).toBeLessThanOrEqual(Math.ceil(Math.log2(offsets.length)));
  });

  it("returns 0 for no pages", () => {
    expect(pageAtOffset([], 10)).toBe(0);
  });
});
