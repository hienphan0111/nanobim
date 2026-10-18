import { describe, expect, it } from "vitest";
import { parseTsv, planPaste, type ColumnValidator } from "./tsv-paste.js";

describe("planPaste trimming", () => {
  it("stores the trimmed value for number and integer columns", () => {
    const plan = planPaste({ rows: 2, cols: 2 }, { row: 0, col: 0 }, [[" 1,000.5 ", " 7 "]], [{ kind: "number" }, { kind: "integer" }]);
    expect(plan).toEqual({ ok: true, changes: [{ row: 0, col: 0, value: "1,000.5" }, { row: 0, col: 1, value: "7" }] });
  });
});

describe("parseTsv", () => {
  it("handles CRLF/LF, trailing newline and BOM", () => {
    expect(parseTsv("﻿a\tb\r\nc\td\r\n")).toEqual([["a", "b"], ["c", "d"]]);
    expect(parseTsv("a\tb\nc\td\n")).toEqual([["a", "b"], ["c", "d"]]);
    expect(parseTsv("a\tb")).toEqual([["a", "b"]]);
    expect(parseTsv("")).toEqual([]);
  });
  it("supports Excel quoting", () => {
    expect(parseTsv('"a\tb"\t"line1\nline2"\t"say ""hi"""\r\nx\t\ty\n')).toEqual([
      ["a\tb", "line1\nline2", 'say "hi"'],
      ["x", "", "y"],
    ]);
  });
  it("keeps empty trailing cell rows", () => {
    expect(parseTsv("a\t\n\t\n")).toEqual([["a", ""], ["", ""]]);
  });
});

const grid = { rows: 1000, cols: 20 };
const text: ColumnValidator = { kind: "text", maxLength: 10 };

describe("planPaste", () => {
  it("returns changes for a valid paste", () => {
    const r = planPaste(grid, { row: 1, col: 1 }, [["a", "1"], ["b", "2"]], [
      text, text, { kind: "integer" },
    ]);
    expect(r).toEqual({
      ok: true,
      changes: [
        { row: 1, col: 1, value: "a" },
        { row: 1, col: 2, value: "1" },
        { row: 2, col: 1, value: "b" },
        { row: 2, col: 2, value: "2" },
      ],
    });
  });

  it("is all-or-nothing on a 10x10 paste with one invalid cell", () => {
    const cells = Array.from({ length: 10 }, () => Array.from({ length: 10 }, () => "5"));
    cells[3]![4] = "abc";
    const r = planPaste(grid, { row: 0, col: 0 }, cells, Array.from({ length: 20 }, () => ({ kind: "number" as const })));
    expect(r).toEqual({ ok: false, errors: [{ row: 3, col: 4, code: "INVALID_NUMBER" }] });
  });

  it("reports OUT_OF_BOUNDS", () => {
    const r = planPaste(grid, { row: 999, col: 19 }, [["a", "b"], ["c", "d"]], []);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.every((e) => e.code === "OUT_OF_BOUNDS")).toBe(true);
  });

  it("rejects negative anchors", () => {
    const r = planPaste(grid, { row: -1, col: 0 }, [["a"]], []);
    expect(r).toEqual({ ok: false, errors: [{ row: -1, col: 0, code: "OUT_OF_BOUNDS" }] });
  });

  it.each([NaN, Infinity, -Infinity, 0.5])("rejects invalid anchor coordinates (%s)", (coordinate) => {
    for (const anchor of [{ row: coordinate, col: 0 }, { row: 0, col: coordinate }]) {
      expect(planPaste(grid, anchor, [["invalid number"]], [{ kind: "number" }])).toEqual({
        ok: false,
        errors: [{ ...anchor, code: "OUT_OF_BOUNDS" }],
      });
    }
  });

  it.each([NaN, Infinity, -Infinity, 0.5, -1, 0])("rejects cells in invalid or empty grid dimensions (%s)", (size) => {
    for (const dimensions of [{ rows: size, cols: 20 }, { rows: 1000, cols: size }]) {
      expect(planPaste(dimensions, { row: 0, col: 0 }, [["a"]], [])).toEqual({
        ok: false,
        errors: [{ row: 0, col: 0, code: "OUT_OF_BOUNDS" }],
      });
    }
  });

  it("rejects more than 20000 cells", () => {
    const cells = Array.from({ length: 1001 }, () => Array.from({ length: 20 }, () => "x"));
    const r = planPaste({ rows: 5000, cols: 20 }, { row: 0, col: 0 }, cells, []);
    expect(r).toEqual({ ok: false, errors: [{ row: 0, col: 0, code: "TOO_MANY_CELLS" }] });
  });

  it("keeps formula-like text literal and flagged", () => {
    const r = planPaste(grid, { row: 0, col: 0 }, [["=SUM(A1)", "-x", "plain"]], [text, text, text]);
    expect(r).toEqual({
      ok: true,
      changes: [
        { row: 0, col: 0, value: "=SUM(A1)", isFormulaLike: true },
        { row: 0, col: 1, value: "-x", isFormulaLike: true },
        { row: 0, col: 2, value: "plain" },
      ],
    });
  });

  it("validates text length and enum", () => {
    const r = planPaste(grid, { row: 0, col: 0 }, [["waytoolongtext", "z"]], [text, { kind: "enum", values: ["a", "b"] }]);
    expect(r).toEqual({
      ok: false,
      errors: [
        { row: 0, col: 0, code: "TOO_LONG" },
        { row: 0, col: 1, code: "NOT_IN_ENUM" },
      ],
    });
  });

  it("parses numbers by locale", () => {
    const en: ColumnValidator = { kind: "number" };
    const vi: ColumnValidator = { kind: "number", locale: "vi" };
    const ok = (v: string, c: ColumnValidator) => planPaste(grid, { row: 0, col: 0 }, [[v]], [c]).ok;
    expect(ok("1,234.5", en)).toBe(true);
    expect(ok("1.234,5", en)).toBe(false);
    expect(ok("1.234,5", vi)).toBe(true);
    expect(ok("1,234.5", vi)).toBe(false);
    expect(ok("-12.5", en)).toBe(true);
    expect(ok("1,23", en)).toBe(false);
    expect(ok("", en)).toBe(true);
  });

  it("validates integers", () => {
    const ok = (v: string) => planPaste(grid, { row: 0, col: 0 }, [[v]], [{ kind: "integer" }]).ok;
    expect(ok("1,000")).toBe(true);
    expect(ok("-5")).toBe(true);
    expect(ok("1.5")).toBe(false);
  });
});
