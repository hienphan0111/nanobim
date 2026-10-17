import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import type { Rollup } from "vite";
import { describe, expect, it } from "vitest";
import { generateValidators, VALIDATORS_FILE } from "../scripts/generate-validators.js";
import { validate as validateBrowser, listSchemaNames as browserNames } from "./browser.js";
import { CONTRACTS_DIR, listSchemaNames, validate as validateNode } from "./index.js";

const examplesDir = join(CONTRACTS_DIR, "examples");
const examples = readdirSync(examplesDir)
  .filter((f) => f.endsWith(".json"))
  .map((f) => f.slice(0, -".json".length))
  .filter((n) => listSchemaNames().includes(n));
const forbidden = /node:|\bnew Function\b|\beval\s*\(/;

async function bundleBrowserEntry(): Promise<string> {
  const result = await build({
    configFile: false,
    logLevel: "silent",
    build: {
      write: false,
      target: "es2022",
      minify: false,
      lib: { entry: fileURLToPath(new URL("./browser.ts", import.meta.url)), formats: ["es"] },
    },
  });
  const outputs = (Array.isArray(result) ? result : [result]) as Rollup.RollupOutput[];
  return outputs
    .flatMap((o) => o.output)
    .map((chunk) => (chunk.type === "chunk" ? chunk.code : ""))
    .join("\n");
}

describe("browser entry", () => {
  it("exposes the same schema names as the Node entry", () => {
    expect(browserNames()).toEqual(listSchemaNames());
  });

  it("validates the desktop-command example", () => {
    const data: unknown = JSON.parse(readFileSync(join(examplesDir, "desktop-command.json"), "utf8"));
    expect(validateBrowser("desktop-command", data)).toEqual({ ok: true });
  });

  it.each(examples)("agrees with the Node entry on example %s", (name) => {
    const data: unknown = JSON.parse(readFileSync(join(examplesDir, `${name}.json`), "utf8"));
    expect(validateBrowser(name, data)).toEqual(validateNode(name, data));
  });

  it("reports the same field errors as the Node entry", () => {
    expect(validateBrowser("issue-create", {})).toEqual(validateNode("issue-create", {}));
  });

  it("throws for an unknown schema", () => {
    expect(() => validateBrowser("does-not-exist", {})).toThrow(/Unknown/);
  });

  it("has no node: import and no runtime code generation in the generated source", () => {
    const source = readFileSync(VALIDATORS_FILE, "utf8");
    expect(source).not.toMatch(forbidden);
    expect(readFileSync(new URL("./browser.ts", import.meta.url), "utf8")).not.toMatch(forbidden);
  });

  it("bundles for the browser without node: imports or eval", async () => {
    const code = await bundleBrowserEntry();
    expect(code).toContain("desktop-command");
    expect(code.match(new RegExp(".{40}(" + forbidden.source + ").{40}", "s"))?.[0]).toBeUndefined();
  }, 60_000);

  it("matches the committed generated file (no drift from docs/prd/contracts/schemas)", () => {
    expect(readFileSync(VALIDATORS_FILE, "utf8")).toBe(generateValidators());
  });
});
