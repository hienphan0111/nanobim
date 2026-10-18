import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const IMPORT_RE = /^\s*(?:import|export)\b[^;'"]*?\bfrom\s*["']([^"']+)["']|^\s*import\s*["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)|\brequire\s*\(\s*["']([^"']+)["']\s*\)/gm;

function specifiers(file: string): string[] {
  const source = readFileSync(file, "utf8");
  return [...source.matchAll(IMPORT_RE)].map((m) => m[1] ?? m[2] ?? m[3] ?? m[4] ?? "");
}

function graph(entry: string, seen = new Set<string>()): Set<string> {
  if (seen.has(entry)) return seen;
  seen.add(entry);
  for (const spec of specifiers(entry)) {
    if (!spec.startsWith(".")) continue;
    const base = resolve(dirname(entry), spec);
    const target = [base, base.replace(/\.js$/, ".ts")].find((p) => p.endsWith(".ts") && existsSync(p));
    if (target) graph(target, seen);
  }
  return seen;
}

describe("/view entry", () => {
  const entry = fileURLToPath(new URL("./view.ts", import.meta.url));

  it("has no node: or bare-module import anywhere in its module graph", () => {
    const files = graph(entry);
    expect(files.size).toBeGreaterThan(0);
    for (const file of files) {
      for (const spec of specifiers(file)) expect(spec.startsWith("."), `${file} imports ${spec}`).toBe(true);
    }
  });

  it("is exposed as the ./view subpath and no longer from the root entry", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { exports: Record<string, string> };
    expect(pkg.exports["./view"]).toBe("./src/view.ts");
    expect(readFileSync(new URL("./index.ts", import.meta.url), "utf8")).not.toMatch(/addin-lane-status/);
  });
});
