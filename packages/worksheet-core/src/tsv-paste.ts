export const MAX_PASTE_CELLS = 20_000;

export function parseTsv(text: string): string[][] {
  const src = text.startsWith("﻿") ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  let atCellStart = true;
  let pending = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    pending = true;
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i++;
        } else inQuotes = false;
      } else cell += ch;
    } else if (ch === '"' && atCellStart) {
      inQuotes = true;
      atCellStart = false;
    } else if (ch === "\t") {
      row.push(cell);
      cell = "";
      atCellStart = true;
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      atCellStart = true;
      pending = false;
    } else {
      cell += ch;
      atCellStart = false;
    }
  }
  if (pending) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

export type Locale = "en" | "vi";

export type ColumnValidator =
  | { kind: "number"; locale?: Locale }
  | { kind: "integer"; locale?: Locale }
  | { kind: "text"; maxLength?: number }
  | { kind: "enum"; values: readonly string[] };

export type PasteErrorCode =
  | "OUT_OF_BOUNDS"
  | "TOO_MANY_CELLS"
  | "INVALID_NUMBER"
  | "INVALID_INTEGER"
  | "TOO_LONG"
  | "NOT_IN_ENUM";

export interface PasteChange {
  row: number;
  col: number;
  value: string;
  isFormulaLike?: true;
}

export interface PasteError {
  row: number;
  col: number;
  code: PasteErrorCode;
}

export type PastePlan =
  | { ok: true; changes: PasteChange[] }
  | { ok: false; errors: PasteError[] };

const NUMBER_RE: Record<Locale, RegExp> = {
  en: /^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/,
  vi: /^[+-]?(?:\d{1,3}(?:\.\d{3})+|\d+)(?:,\d+)?$/,
};
const INTEGER_RE: Record<Locale, RegExp> = {
  en: /^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)$/,
  vi: /^[+-]?(?:\d{1,3}(?:\.\d{3})+|\d+)$/,
};

const FORMULA_PREFIX = /^[=+\-@]/;

function validate(value: string, v: ColumnValidator | undefined): PasteErrorCode | undefined {
  if (!v) return undefined;
  switch (v.kind) {
    case "number":
      return value.trim() === "" || NUMBER_RE[v.locale ?? "en"].test(value.trim()) ? undefined : "INVALID_NUMBER";
    case "integer":
      return value.trim() === "" || INTEGER_RE[v.locale ?? "en"].test(value.trim()) ? undefined : "INVALID_INTEGER";
    case "text":
      return v.maxLength !== undefined && value.length > v.maxLength ? "TOO_LONG" : undefined;
    case "enum":
      return v.values.includes(value) ? undefined : "NOT_IN_ENUM";
  }
}

/** Validators are indexed by absolute grid column; columns without one accept any text. */
export function planPaste(
  grid: { rows: number; cols: number },
  anchor: { row: number; col: number },
  cells: string[][],
  validators: ColumnValidator[],
): PastePlan {
  let total = 0;
  for (const r of cells) total += r.length;
  if (total > MAX_PASTE_CELLS) {
    return { ok: false, errors: [{ row: anchor.row, col: anchor.col, code: "TOO_MANY_CELLS" }] };
  }

  const errors: PasteError[] = [];
  const changes: PasteChange[] = [];
  const validDimensions = Number.isInteger(grid.rows) && Number.isInteger(grid.cols);
  cells.forEach((line, r) => {
    line.forEach((value, c) => {
      const row = anchor.row + r;
      const col = anchor.col + c;
      if (
        !validDimensions || !Number.isInteger(row) || !Number.isInteger(col) ||
        row < 0 || col < 0 || row >= grid.rows || col >= grid.cols
      ) {
        errors.push({ row, col, code: "OUT_OF_BOUNDS" });
        return;
      }
      const validator = validators[col];
      const code = validate(value, validator);
      if (code) {
        errors.push({ row, col, code });
        return;
      }
      if (validator && (validator.kind === "number" || validator.kind === "integer")) {
        value = value.trim();
      }
      const isText = !validator || validator.kind === "text";
      changes.push(isText && FORMULA_PREFIX.test(value) ? { row, col, value, isFormulaLike: true } : { row, col, value });
    });
  });
  return errors.length > 0 ? { ok: false, errors } : { ok: true, changes };
}
