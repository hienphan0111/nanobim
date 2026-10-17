import type { RawValidationError } from "../result.js";

export type CompiledValidator = ((data: unknown) => boolean) & {
  errors?: RawValidationError[] | null;
};

export const VALIDATORS: Readonly<Record<string, CompiledValidator>>;
