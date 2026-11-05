export type SnapshotScopeKind =
  "SELECTED_ELEMENTS" | "ACTIVE_VIEW" | "EXPLICIT_IDS";

export const SNAPSHOT_SCOPE_KINDS: readonly SnapshotScopeKind[] = [
  "SELECTED_ELEMENTS",
  "ACTIVE_VIEW",
  "EXPLICIT_IDS",
];

export const MAX_UNIQUE_IDS = 10_000;
export const MAX_FIELDS = 100;

export const DEFAULT_FIELDS: readonly string[] = [
  "builtin:ALL_MODEL_MARK",
  "builtin:ALL_MODEL_INSTANCE_COMMENTS",
];

const FIELD_PATTERN =
  /^(?:builtin:[A-Z0-9_]+|shared:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

export type UniqueIdsResult =
  { ok: true; values: string[] } | { ok: false; error: "EMPTY" | "TOO_MANY" };

export type FieldsResult =
  | { ok: true; values: string[] }
  | {
      ok: false;
      error: "EMPTY" | "TOO_MANY" | { invalidLine: number; text: string };
    };

function dedupe(lines: string[]): string[] {
  return [...new Set(lines)];
}

/** Split on newlines, trim, drop blanks and duplicates (first-seen order). */
export function parseLines(text: string): string[] {
  return dedupe(
    text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l !== ""),
  );
}

export function validateUniqueIds(text: string): UniqueIdsResult {
  const values = parseLines(text);
  if (values.length === 0) return { ok: false, error: "EMPTY" };
  if (values.length > MAX_UNIQUE_IDS) return { ok: false, error: "TOO_MANY" };
  return { ok: true, values };
}

export function validateFields(text: string): FieldsResult {
  const raw = text.split(/\r?\n/);
  for (let i = 0; i < raw.length; i++) {
    const line = (raw[i] ?? "").trim();
    if (line !== "" && !FIELD_PATTERN.test(line)) {
      return { ok: false, error: { invalidLine: i + 1, text: line } };
    }
  }
  const values = parseLines(text);
  if (values.length === 0) return { ok: false, error: "EMPTY" };
  if (values.length > MAX_FIELDS) return { ok: false, error: "TOO_MANY" };
  return { ok: true, values };
}

export function isFormValid(input: {
  kind: SnapshotScopeKind;
  idsText: string;
  fieldsText: string;
}): boolean {
  if (input.kind === "EXPLICIT_IDS" && !validateUniqueIds(input.idsText).ok)
    return false;
  return validateFields(input.fieldsText).ok;
}
