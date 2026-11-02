import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("renderer imports", () => {
  it("uses no node:* module and no @mach-bim/contracts root import", () => {
    const dir = __dirname;
    const files = (d: string): string[] =>
      readdirSync(d, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? files(join(d, e.name)) : /\.tsx?$/.test(e.name) && !/\.test\./.test(e.name) ? [join(d, e.name)] : [],
      );
    for (const f of files(dir)) {
      const src = readFileSync(f, "utf8");
      expect(src, f).not.toMatch(/from\s+["']node:/);
      expect(src, f).not.toMatch(/from\s+["']@mach-bim\/contracts["']/);
    }
  }, 60_000);
});
