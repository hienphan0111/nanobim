import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
const dist = (...parts: string[]) => path.join(root, "dist", ...parts);
// A module specifier, not a property name such as `{node: n}` in React's bundle.
const NODE_SPECIFIER = /(?:from\s*|require\(\s*|import\(\s*|import\s*)["']node:/;

describe("build output", () => {
  beforeAll(() => {
    execFileSync("npm", ["run", "build"], { cwd: root, stdio: "pipe", shell: process.platform === "win32" });
  }, 180_000);

  it("produces main, preload and renderer entries", () => {
    expect(existsSync(dist("main", "index.js"))).toBe(true);
    expect(existsSync(dist("preload", "preload.js"))).toBe(true);
    expect(existsSync(dist("renderer", "index.html"))).toBe(true);
  });

  it("keeps node: specifiers out of the preload and renderer bundles", () => {
    const files = [dist("preload", "preload.js")];
    const assets = dist("renderer", "assets");
    for (const name of readdirSync(assets)) files.push(path.join(assets, name));
    for (const file of files) {
      const code = readFileSync(file, "utf8");
      expect(code, file).not.toMatch(NODE_SPECIFIER);
      expect(code, file).not.toMatch(/require\(["'](?:fs|path|crypto|os|child_process)["']\)/);
    }
  });
});
