import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const packagesDir = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const FORBIDDEN = /(?:from\s*|import\s*\(?\s*|require\s*\(\s*|import\s+)["'](electron|next)(?:\/[^"']*)?["']/;

export function findForbiddenImports(source: string): string[] {
  return source
    .split("\n")
    .filter((line) => FORBIDDEN.test(line))
    .map((line) => line.trim());
}

function sourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "node_modules" ? [] : sourceFiles(path);
    return /\.(ts|tsx|mts|js|jsx|mjs)$/.test(name) && !/\.test\./.test(name) ? [path] : [];
  });
}

function isShared(pkgDir: string): boolean {
  const file = join(pkgDir, "package.json");
  if (!existsSync(file)) return false;
  const pkg = JSON.parse(readFileSync(file, "utf8")) as { "mach-bim"?: { shared?: boolean } };
  return pkg["mach-bim"]?.shared === true;
}

function boundaryFiles(): string[] {
  const dirs = readdirSync(packagesDir)
    .map((name) => join(packagesDir, name))
    .filter((dir) => statSync(dir).isDirectory())
    .filter((dir) => dir.endsWith("platform-ports") || isShared(dir));
  return dirs.flatMap((dir) => sourceFiles(join(dir, "src")));
}

describe("import boundary", () => {
  it("detects electron and next imports in a fixture", () => {
    expect(findForbiddenImports(`import { app } from "electron";`)).toHaveLength(1);
    expect(findForbiddenImports(`import Link from 'next/link';`)).toHaveLength(1);
    expect(findForbiddenImports(`import "next";`)).toHaveLength(1);
    expect(findForbiddenImports(`const e = require("electron");`)).toHaveLength(1);
    expect(findForbiddenImports(`const m = await import("next/headers");`)).toHaveLength(1);
    expect(findForbiddenImports(`import x from "./electron-helper";`)).toHaveLength(0);
    expect(findForbiddenImports(`import x from "nextra";`)).toHaveLength(0);
  });

  it("platform-ports and shared packages do not import electron or next", () => {
    const files = boundaryFiles();
    expect(files.some((f) => f.endsWith("ports.ts"))).toBe(true);
    const offenders = files.filter((f) => findForbiddenImports(readFileSync(f, "utf8")).length > 0);
    expect(offenders).toEqual([]);
  });
});
