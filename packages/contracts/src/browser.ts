// Browser-safe entry: uses only the precompiled validators (no Node built-ins, fs, or runtime compilation).
import { toFieldError } from "./result.js";
import type { ValidationResult } from "./result.js";
import type { CompiledValidator } from "./generated/validators.js";
import { VALIDATORS } from "./generated/validators.js";

export type { FieldError, ValidationResult } from "./result.js";

const validators: Record<string, CompiledValidator | undefined> = VALIDATORS;

export function listSchemaNames(): string[] {
  return Object.keys(VALIDATORS).sort();
}

export function validate(schemaName: string, data: unknown): ValidationResult {
  const name = schemaName.endsWith(".json") ? schemaName.slice(0, -".json".length) : schemaName;
  const validator = Object.hasOwn(validators, name) ? validators[name] : undefined;
  if (!validator) throw new Error(`Unknown contract schema: ${schemaName}`);
  if (validator(data)) return { ok: true };
  return { ok: false, errors: (validator.errors ?? []).map(toFieldError) };
}
