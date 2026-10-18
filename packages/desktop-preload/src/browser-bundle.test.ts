import { fileURLToPath } from "node:url";
import { isBuiltin } from "node:module";
import { build } from "vite";
import { describe, expect, it } from "vitest";

describe("preload bundle graph", () => {
  it("builds for the browser target with no node: specifier or Node built-in import", async () => {
    const result = await build({
      configFile: false,
      logLevel: "silent",
      plugins: [{
        name: "reject-node-imports",
        enforce: "pre",
        resolveId(source) {
          if (source.startsWith("node:") || isBuiltin(source)) {
            throw new Error(`Node import in preload graph: ${source}`);
          }
          return null;
        },
      }],
      build: {
        write: false,
        target: "es2022",
        minify: false,
        lib: {
          entry: fileURLToPath(new URL("./index.ts", import.meta.url)),
          formats: ["es"],
          fileName: "preload",
        },
      },
    });
    const outputs = Array.isArray(result) ? result : [result];
    const code = outputs
      .flatMap((o) => {
        if (!("output" in o)) throw new Error("Expected a completed browser build");
        return o.output;
      })
      .map((chunk) => (chunk.type === "chunk" ? chunk.code : ""))
      .join("\n");
    expect(code).toContain("shared.getEvents");
    expect(code).not.toMatch(/node:|from\s+["'](?:fs|path|crypto)["']/);
  }, 60_000);
});
