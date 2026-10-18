import { describe, expect, it } from "vitest";
import { computeGridWindow, rowCountFor, rowsToFetch } from "./virtual-grid.js";

const base = {
  rowCount: 50_000,
  rowHeight: 28,
  columnWidths: [100, 50, 200, 80, 120],
  scrollTop: 0,
  scrollLeft: 0,
  viewportWidth: 300,
  viewportHeight: 280,
  overscanRows: 0,
  overscanCols: 0,
};

describe("computeGridWindow size validation", () => {
  it.each([NaN, Infinity, 0, -5])("throws RangeError for rowHeight %s", (rowHeight) => {
    expect(() => computeGridWindow({ ...base, rowHeight })).toThrow(RangeError);
  });
  it.each([NaN, Infinity, 0, -1])("throws RangeError for column width %s", (w) => {
    expect(() => computeGridWindow({ ...base, columnWidths: [100, w] })).toThrow(RangeError);
  });
});

describe("computeGridWindow rows", () => {
  it("reports totals for 50,000 rows at 28px", () => {
    expect(computeGridWindow(base).totalHeight).toBe(1_400_000);
  });

  it("matches a hand calculation mid-scroll", () => {
    // scrollTop 700_000 / 28 = row 25_000; 280px viewport = 10 rows
    const w = computeGridWindow({ ...base, scrollTop: 700_000, overscanRows: 3 });
    expect(w.rowStart).toBe(24_997);
    expect(w.rowEnd).toBe(25_013);
  });

  it("includes a partially visible last row", () => {
    const w = computeGridWindow({ ...base, scrollTop: 14 });
    expect(w.rowStart).toBe(0);
    expect(w.rowEnd).toBe(11);
  });

  it("clamps at both ends", () => {
    expect(computeGridWindow({ ...base, overscanRows: 5 }).rowStart).toBe(0);
    const w = computeGridWindow({ ...base, scrollTop: 9e9, overscanRows: 5 });
    expect(w.rowEnd).toBe(50_000);
    expect(w.rowStart).toBeLessThan(w.rowEnd);
  });

  it("yields an empty range for zero rows", () => {
    const w = computeGridWindow({ ...base, rowCount: 0 });
    expect([w.rowStart, w.rowEnd, w.totalHeight]).toEqual([0, 0, 0]);
  });
});

describe("computeGridWindow columns", () => {
  // offsets: 0,100,150,350,430,550
  it("at the left edge", () => {
    const w = computeGridWindow(base);
    expect([w.colStart, w.colEnd]).toEqual([0, 3]);
    expect(w.totalWidth).toBe(550);
  });

  it("mid-scroll", () => {
    const w = computeGridWindow({ ...base, scrollLeft: 120, viewportWidth: 100 });
    expect([w.colStart, w.colEnd]).toEqual([1, 3]);
  });

  it("at a column boundary", () => {
    const w = computeGridWindow({ ...base, scrollLeft: 150, viewportWidth: 200 });
    expect([w.colStart, w.colEnd]).toEqual([2, 3]);
  });

  it("includes a column visible by less than one pixel after fractional scrolling", () => {
    const w = computeGridWindow({ ...base, scrollLeft: 50.5 });
    expect([w.colStart, w.colEnd]).toEqual([0, 4]);
  });

  it("includes a partially visible column with fractional widths", () => {
    const w = computeGridWindow({
      ...base,
      columnWidths: [100.25, 50.25, 200],
      viewportWidth: 151,
    });
    expect([w.colStart, w.colEnd]).toEqual([0, 3]);
  });

  it("excludes the column starting exactly at a fractional viewport edge", () => {
    const w = computeGridWindow({
      ...base,
      columnWidths: [100.25, 50.25, 200],
      viewportWidth: 150.5,
    });
    expect([w.colStart, w.colEnd]).toEqual([0, 2]);
  });

  it("at the right edge", () => {
    const w = computeGridWindow({ ...base, scrollLeft: 250, viewportWidth: 300 });
    expect([w.colStart, w.colEnd]).toEqual([2, 5]);
  });

  it("applies and clamps overscan", () => {
    const w = computeGridWindow({ ...base, scrollLeft: 250, overscanCols: 2 });
    expect([w.colStart, w.colEnd]).toEqual([0, 5]);
  });

  it("handles no columns", () => {
    const w = computeGridWindow({ ...base, columnWidths: [] });
    expect([w.colStart, w.colEnd, w.totalWidth]).toEqual([0, 0, 0]);
  });

  it("windows a 1,000 x 20 local worksheet", () => {
    const w = computeGridWindow({
      ...base,
      rowCount: 1000,
      columnWidths: Array.from({ length: 20 }, () => 90),
      scrollTop: 14_000,
      scrollLeft: 900,
      viewportWidth: 360,
    });
    expect([w.rowStart, w.rowEnd]).toEqual([500, 510]);
    expect([w.colStart, w.colEnd]).toEqual([10, 14]);
    expect(w.totalHeight).toBe(28_000);
    expect(w.totalWidth).toBe(1800);
  });
});

describe("rowCountFor", () => {
  it("adds one placeholder while more pages exist", () => {
    expect(rowCountFor(100, true)).toBe(101);
    expect(rowCountFor(100, false)).toBe(100);
  });
});

describe("rowsToFetch", () => {
  const win = (rowEnd: number) => ({ rowStart: 0, rowEnd, colStart: 0, colEnd: 1, totalHeight: 0, totalWidth: 0 });

  it("requests nothing inside loaded rows", () => {
    expect(rowsToFetch(win(100), 100, true)).toEqual({ kind: "none" });
  });

  it("requests exactly one next cursor past loaded rows", () => {
    expect(rowsToFetch(win(101), 100, true)).toEqual({ kind: "next-cursor" });
    expect(rowsToFetch(win(500), 100, true)).toEqual({ kind: "next-cursor" });
  });

  it("requests nothing when no more pages", () => {
    expect(rowsToFetch(win(101), 100, false)).toEqual({ kind: "none" });
  });
});
