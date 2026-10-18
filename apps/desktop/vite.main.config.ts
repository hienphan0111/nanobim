import { builtinModules } from "node:module";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

// Workspace packages ship TypeScript sources, so main is bundled; only Node and Electron stay external.
export default defineConfig({
  build: {
    outDir: fileURLToPath(new URL("./dist/main", import.meta.url)),
    emptyOutDir: true,
    target: "node24",
    ssr: fileURLToPath(new URL("./src/main/index.ts", import.meta.url)),
    rollupOptions: {
      external: ["electron", ...builtinModules, ...builtinModules.map((m) => `node:${m}`)],
      output: { format: "es", entryFileNames: "index.js" },
    },
  },
  ssr: { noExternal: true },
});
