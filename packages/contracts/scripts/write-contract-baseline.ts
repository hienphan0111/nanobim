import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { extractSurface } from "./contract-surface.js";

const here = dirname(fileURLToPath(import.meta.url));
export const CONTRACTS_DIR = join(here, "../../../docs/prd/contracts");
export const BASELINE_FILE = join(here, "../src/fixtures/contract-baseline.json");

export function serialiseSurface(surface: unknown): string {
  return `${JSON.stringify(surface, null, 2)}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(BASELINE_FILE, serialiseSurface(extractSurface(CONTRACTS_DIR)));
  console.log(`wrote ${BASELINE_FILE}`);
}
