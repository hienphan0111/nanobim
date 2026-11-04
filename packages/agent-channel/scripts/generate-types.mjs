import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compileFromFile } from "json-schema-to-typescript";

const here = dirname(fileURLToPath(import.meta.url));

for (const [name, outName] of [
  ["agent-channel-hello", "hello"],
  ["agent-channel-hello-ack", "hello-ack"],
  ["agent-channel-request", "request"],
  ["agent-channel-reply", "reply"],
  ["agent-device-credential-set", "device-credential-set"],
  ["agent-device-credential-clear", "device-credential-clear"],
  ["agent-project-bindings", "project-bindings"],
]) {
  const schema = join(here, `../../../docs/prd/contracts/schemas/${name}.json`);
  const out = join(here, `../src/generated/${outName}.ts`);
  const ts = await compileFromFile(schema, {
    additionalProperties: false,
    bannerComment: `/* GENERATED from docs/prd/contracts/schemas/${name}.json by scripts/generate-types.mjs. Do not edit. */`,
  });
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, ts);
}
