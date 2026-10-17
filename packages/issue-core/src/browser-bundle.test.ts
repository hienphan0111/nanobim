import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { build } from "vite";
import { describe, expect, it } from "vitest";

async function bundleIndex(): Promise<string> {
  const result = await build({
    configFile: false,
    logLevel: "silent",
    build: {
      write: false,
      target: "es2022",
      minify: false,
      lib: {
        entry: fileURLToPath(new URL("./index.ts", import.meta.url)),
        formats: ["iife"],
        name: "IssueCore",
      },
    },
  });
  const outputs = Array.isArray(result) ? result : [result];
  return outputs
    .flatMap((o) => {
      if (!("output" in o)) throw new Error("Expected a completed browser build");
      return o.output;
    })
    .map((chunk) => (chunk.type === "chunk" ? chunk.code : ""))
    .join("\n");
}

describe("browser-target build", () => {
  it("bundles without Node built-ins and runs without runtime code generation", async () => {
    const code = await bundleIndex();
    expect(code).not.toMatch(/node:|\bnew Function\b|\beval\s*\(/);
    const result: unknown = runInNewContext(
      `${code}\nIssueCore.buildTransitionRequest("11111111-1111-4111-8111-111111111111", "SUBMIT", {});`,
      {},
      { contextCodeGeneration: { strings: false, wasm: false }, timeout: 5_000 },
    );
    expect(result).toMatchObject({ ok: false });
  }, 60_000);
});
