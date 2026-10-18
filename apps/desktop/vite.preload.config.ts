import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

// Sandboxed preloads run as classic scripts: CommonJS, with only `electron` required.
export default defineConfig({
  build: {
    outDir: fileURLToPath(new URL("./dist/preload", import.meta.url)),
    emptyOutDir: true,
    target: "es2022",
    minify: false,
    lib: { entry: fileURLToPath(new URL("./src/preload/preload.ts", import.meta.url)), formats: ["cjs"], fileName: () => "preload.js" },
    rollupOptions: { external: ["electron"] },
  },
});
