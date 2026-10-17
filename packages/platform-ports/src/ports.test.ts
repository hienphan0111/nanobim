import {
  readdirSync, readFileSync, statSync, existsSync,
  mkdtempSync, mkdirSync, writeFileSync, rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const packagesDir = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const FORBIDDEN = /^(electron|next)(\/|$)/;

function findForbiddenImports(source: string, fileName = "fixture.ts"): string[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const imports: string[] = [];
  function visit(node: ts.Node): void {
    let specifier: ts.Node | undefined;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      specifier = node.moduleSpecifier;
    } else if (ts.isExternalModuleReference(node)) {
      specifier = node.expression;
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      specifier = node.argument.literal;
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      specifier = node.arguments[0];
    }
    if (specifier && ts.isStringLiteralLike(specifier) && FORBIDDEN.test(specifier.text)) {
      imports.push(node.getText(file));
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return imports;
}

function sourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "node_modules" ? [] : sourceFiles(path);
    return /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(name) ? [path] : [];
  });
}

function isShared(pkgDir: string): boolean {
  const file = join(pkgDir, "package.json");
  if (!existsSync(file)) return false;
  const pkg: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (typeof pkg !== "object" || pkg === null || !("mach-bim" in pkg)) return false;
  const metadata = pkg["mach-bim"];
  return typeof metadata === "object" && metadata !== null &&
    "shared" in metadata && metadata.shared === true;
}

function boundaryFiles(root = packagesDir): string[] {
  const dirs = readdirSync(root)
    .filter((name) => name === "platform-ports" || isShared(join(root, name)))
    .map((name) => join(root, name))
    .filter((dir) => statSync(dir).isDirectory());
  return dirs.flatMap((dir) => sourceFiles(join(dir, "src")));
}

describe("import boundary", () => {
  it.each([
    `import { app } from\n"electron";`,
    `import /* platform */ "electron";`,
    `const e = require(\n"electron"\n);`,
    `const m = import(/* platform */ "next/headers");`,
    `export { default } from\n"next/link";`,
    `type App = import("electron").App;`,
    `import electron = require("electron");`,
    `import type { App } from "electron";`,
    "const m = import(`next/headers`);",
  ])("detects forbidden module syntax: %s", (source) => {
    expect(findForbiddenImports(source)).toHaveLength(1);
  });

  it.each([
    `// import { app } from "electron";`,
    `/* import "next"; */`,
    `const example = 'import "electron";';`,
  ])("ignores comments and fixture strings: %s", (source) => {
    expect(findForbiddenImports(source)).toEqual([]);
  });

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
    const offenders = files.filter((f) => findForbiddenImports(readFileSync(f, "utf8"), f).length > 0);
    expect(offenders).toEqual([]);
  });

  it("scans nested sources and tests in platform-ports and marked shared packages", () => {
    const root = mkdtempSync(join(tmpdir(), "platform-ports-boundary-"));
    try {
      const fixtures = [
        ["platform-ports", {}, "ports.ts"],
        ["shared-ui", { "mach-bim": { shared: true } }, "nested/view.tsx"],
        ["shared-tests", { "mach-bim": { shared: true } }, "boundary.test.ts"],
        ["shared-commonjs", { "mach-bim": { shared: true } }, "index.cjs"],
        ["shared-types", { "mach-bim": { shared: true } }, "index.cts"],
        ["desktop-adapter", { "mach-bim": { shared: false } }, "index.ts"],
        ["other-platform-ports", {}, "index.ts"],
      ] as const;
      const expected = [
        "platform-ports/src/ports.ts",
        "shared-ui/src/nested/view.tsx",
        "shared-tests/src/boundary.test.ts",
        "shared-commonjs/src/index.cjs",
        "shared-types/src/index.cts",
      ].map((file) => join(root, file)).sort();
      for (const [name, metadata, relativeFile] of fixtures) {
        const file = join(root, name, "src", relativeFile);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(join(root, name, "package.json"), JSON.stringify(metadata));
        writeFileSync(file, `import /* platform */ "electron";`);
      }
      const files = boundaryFiles(root);
      expect(files.sort()).toEqual(expected);
      expect(files.filter((f) => findForbiddenImports(readFileSync(f, "utf8"), f).length > 0))
        .toEqual(expected);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
