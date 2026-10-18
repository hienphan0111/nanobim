import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import type { ValidateFunction } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { toFieldError } from "./result.js";
import type { ValidationResult } from "./result.js";

export type { FieldError, ValidationResult } from "./result.js";

export const CONTRACTS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../docs/prd/contracts",
);
export const SCHEMAS_DIR = join(CONTRACTS_DIR, "schemas");

let ajv: Ajv2020 | undefined;

function createAjv(): Ajv2020 {
  // PRD schemas (e.g. config-publish and finding) use scalar type arrays.
  // Allow those unions while keeping every other strict check enabled;
  // this changes schema compilation policy, not accepted payload types.
  const instance = new Ajv2020({ strict: true, allowUnionTypes: true, allErrors: true });
  addFormats(instance);
  const files = readdirSync(SCHEMAS_DIR).filter((f) => f.endsWith(".json"));
  for (const file of files) {
    const schema = JSON.parse(readFileSync(join(SCHEMAS_DIR, file), "utf8")) as object;
    // Registering under the file name as $id lets relative $refs resolve offline.
    instance.addSchema({ ...schema, $id: file }, file);
  }
  return instance;
}

export function listSchemaNames(): string[] {
  return readdirSync(SCHEMAS_DIR)
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.slice(0, -".json".length))
    .sort();
}

export function getValidator(schemaName: string): ValidateFunction {
  ajv ??= createAjv();
  const fragmentAt = schemaName.indexOf("#");
  const name = fragmentAt < 0 ? schemaName : schemaName.slice(0, fragmentAt);
  const fragment = fragmentAt < 0 ? "" : schemaName.slice(fragmentAt);
  const file = name.endsWith(".json") ? name : `${name}.json`;
  const validator = ajv.getSchema(`${file}${fragment}`);
  if (!validator) throw new Error(`Unknown contract schema: ${schemaName}`);
  return validator;
}

export function validate(schemaName: string, data: unknown): ValidationResult {
  const validator = getValidator(schemaName);
  if (validator(data)) return { ok: true };
  return { ok: false, errors: (validator.errors ?? []).map(toFieldError) };
}
