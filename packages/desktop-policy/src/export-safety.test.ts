import { describe, expect, it } from "vitest";
import { escapeCsvCell, escapeHtml, isMacroBearingFile, sanitizeFilename, toCsv } from "./index.js";

describe("sanitizeFilename", () => {
  it("prefixes Windows reserved names", () => {
    expect(sanitizeFilename("CON.txt")).toBe("_CON.txt");
    expect(sanitizeFilename("nul")).toBe("_nul");
    expect(sanitizeFilename("com1.tar.gz")).toBe("_com1.tar.gz");
    expect(sanitizeFilename("console.txt")).toBe("console.txt");
  });

  it("strips forbidden and control characters", () => {
    const out = sanitizeFilename('a/b:c?.csv');
    expect(out).toBe("abc.csv");
    expect(sanitizeFilename('a\u0000<b>"|*\\\n.txt')).toBe("ab.txt");
  });

  it("removes trailing dots and spaces and collapses empties", () => {
    expect(sanitizeFilename("...")).toBe("export");
    expect(sanitizeFilename("  ")).toBe("export");
    expect(sanitizeFilename("a. . ")).toBe("a");
    expect(sanitizeFilename("///")).toBe("export");
  });

  it("truncates while preserving the extension", () => {
    const out = sanitizeFilename(`${"a".repeat(300)}.csv`);
    expect(out.length).toBeLessThanOrEqual(150);
    expect(out.endsWith(".csv")).toBe(true);
    expect(sanitizeFilename("abcdefghij.csv", { maxLength: 8 })).toBe("abcd.csv");
  });

  it("does not split a surrogate pair when truncating", () => {
    expect(sanitizeFilename("ab\u{1F600}.csv", { maxLength: 7 })).toBe("ab.csv");
  });

  it("keeps the limit when a reserved prefix is added", () => {
    const out = sanitizeFilename(`con.${"x".repeat(300)}`, { maxLength: 10 });
    expect(out.length).toBeLessThanOrEqual(10);
    expect(out.startsWith("_")).toBe(true);
  });
});

describe("CSV", () => {
  it("neutralizes formulas and quotes", () => {
    const out = escapeCsvCell('=HYPERLINK("x")');
    expect(out).toBe(`"'=HYPERLINK(""x"")"`);
    for (const v of ["+1", "-1", "@a", "\tx", "\rx"]) {
      expect(escapeCsvCell(v), v).toContain("'");
    }
    expect(escapeCsvCell("plain")).toBe("plain");
    expect(escapeCsvCell(-5)).toBe("-5");
    expect(escapeCsvCell(null)).toBe("");
  });

  it("round-trips commas, quotes and newlines", () => {
    const csv = toCsv([
      ["a,b", 'say "hi"', "line1\nline2"],
      ["x", "", "y"],
    ]);
    expect(csv).toBe('"a,b","say ""hi""","line1\nline2"\r\nx,,y');
  });
});

describe("escapeHtml", () => {
  it("escapes markup", () => {
    expect(escapeHtml("<script>")).not.toContain("<");
    expect(escapeHtml(`&<>"'`)).toBe("&amp;&lt;&gt;&quot;&#39;");
  });
});

describe("isMacroBearingFile", () => {
  it("detects macro extensions case-insensitively", () => {
    expect(isMacroBearingFile("A.XLSM")).toBe(true);
    expect(isMacroBearingFile("b.docm")).toBe(true);
    expect(isMacroBearingFile("a.xlsx")).toBe(false);
    expect(isMacroBearingFile("xlsm")).toBe(false);
  });

  it("detects macro extensions hidden behind trailing dots or spaces", () => {
    expect(isMacroBearingFile("evil.xlsm.")).toBe(true);
    expect(isMacroBearingFile("evil.docm . ")).toBe(true);
  });
});
