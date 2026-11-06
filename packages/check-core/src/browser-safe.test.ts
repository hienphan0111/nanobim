import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

describe("check-core browser safety", () => {
  it("has no node: imports in non-test sources", () => {
    const files = walk(__dirname).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
    expect(files.length).toBeGreaterThan(0);
    const offenders = files.filter((f) => /(?:from\s+|import\s*\(?\s*|require\(\s*)["']node:/.test(readFileSync(f, "utf8")));
    expect(offenders).toEqual([]);
  });
});
