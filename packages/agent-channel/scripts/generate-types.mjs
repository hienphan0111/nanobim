import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compileFromFile } from "json-schema-to-typescript";

const here = dirname(fileURLToPath(import.meta.url));
const schema = join(here, "../../../docs/prd/contracts/schemas/agent-channel-hello.json");
const out = join(here, "../src/generated/hello.ts");

const ts = await compileFromFile(schema, {
  additionalProperties: false,
  bannerComment:
    "/* GENERATED from docs/prd/contracts/schemas/agent-channel-hello.json by scripts/generate-types.mjs. Do not edit. */",
});
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, ts);
