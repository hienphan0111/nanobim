export type QuantityLocale = "vi-VN" | "en-US";

export type ParseQuantityResult = { ok: true; value: number | null } | { ok: false; code: "NOT_A_NUMBER" };

const SEPARATORS: Record<QuantityLocale, { group: string; decimal: string }> = {
  "vi-VN": { group: ".", decimal: "," },
  "en-US": { group: ",", decimal: "." },
};

const escape = (c: string): string => `\\${c}`;

function patternFor(locale: QuantityLocale): RegExp {
  const { group, decimal } = SEPARATORS[locale];
  const int = `(?:\\d+|\\d{1,3}(?:${escape(group)}\\d{3})+)`;
  return new RegExp(`^([+-]?)(${int})(?:${escape(decimal)}(\\d+))?$`);
}

/** Empty/whitespace is `null` (missing), never 0. "0" is a valid 0. */
export function parseQuantity(raw: string, { locale }: { locale: QuantityLocale }): ParseQuantityResult {
  const text = raw.trim();
  if (text === "") return { ok: true, value: null };
  const match = patternFor(locale).exec(text);
  if (!match) return { ok: false, code: "NOT_A_NUMBER" };
  const [, sign = "", int = "", frac] = match;
  const digits = int.split(SEPARATORS[locale].group).join("");
  const value = Number(`${sign}${digits}${frac === undefined ? "" : `.${frac}`}`);
  return Number.isFinite(value) ? { ok: true, value } : { ok: false, code: "NOT_A_NUMBER" };
}

export interface FieldDef {
  key: string;
  required: boolean;
  min?: number;
  max?: number;
  integer?: boolean;
}

export type FieldErrorCode = "REQUIRED" | "BELOW_MIN" | "ABOVE_MAX" | "NOT_INTEGER";

export interface QuantityFieldError {
  key: string;
  code: FieldErrorCode;
}

/** Returns undefined when valid. A null optional value is valid; a null required value is REQUIRED. */
export function validateField(def: FieldDef, value: number | null): QuantityFieldError | undefined {
  const error = (code: FieldErrorCode): QuantityFieldError => ({ key: def.key, code });
  if (value === null) return def.required ? error("REQUIRED") : undefined;
  if (def.integer === true && !Number.isInteger(value)) return error("NOT_INTEGER");
  if (def.min !== undefined && value < def.min) return error("BELOW_MIN");
  if (def.max !== undefined && value > def.max) return error("ABOVE_MAX");
  return undefined;
}

/** Errors keyed by field key; a missing key in `values` counts as null. */
export function validateRow(
  defs: readonly FieldDef[],
  values: Readonly<Record<string, number | null | undefined>>,
): Record<string, QuantityFieldError> {
  const errors: Record<string, QuantityFieldError> = {};
  for (const def of defs) {
    const error = validateField(def, values[def.key] ?? null);
    if (error) errors[def.key] = error;
  }
  return errors;
}
