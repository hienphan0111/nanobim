import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compileFromFile } from "json-schema-to-typescript";

const here = dirname(fileURLToPath(import.meta.url));
const schema = join(here, "../../../docs/prd/contracts/schemas/desktop-release-manifest.json");
const out = join(here, "../src/generated/release-manifest.ts");

const ts = await compileFromFile(schema, {
  additionalProperties: false,
  ignoreMinAndMaxItems: true,
  bannerComment:
    "/* GENERATED from docs/prd/contracts/schemas/desktop-release-manifest.json by scripts/generate-types.mjs. Do not edit. */",
});
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, ts);
