export interface FieldError {
  path: string;
  code: string;
  message: string;
}

export type ValidationResult = { ok: true } | { ok: false; errors: FieldError[] };

/** The subset of Ajv's ErrorObject used to build a FieldError. */
export interface RawValidationError {
  keyword: string;
  instancePath: string;
  params: Record<string, unknown>;
  message?: string;
}

export function toFieldError(e: RawValidationError): FieldError {
  const params = e.params;
  let path = e.instancePath;
  // Point at the offending property for required / additionalProperties errors.
  if (e.keyword === "required" && typeof params.missingProperty === "string") {
    path = `${path}/${escapePointer(params.missingProperty)}`;
  } else if (e.keyword === "additionalProperties" && typeof params.additionalProperty === "string") {
    path = `${path}/${escapePointer(params.additionalProperty)}`;
  }
  return { path, code: e.keyword, message: e.message ?? "invalid" };
}

function escapePointer(s: string): string {
  return s.replaceAll("~", "~0").replaceAll("/", "~1");
}
