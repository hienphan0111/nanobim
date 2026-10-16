const FORBIDDEN_FILENAME_CHARS = /[\u0000-\u001f\u007f-\u009f<>:"/\\|?*]/g;
const TRAILING_DOTS_SPACES = /[. ]+$/;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const MACRO_EXTENSIONS = new Set([".xlsm", ".xltm", ".xlam", ".docm", ".dotm", ".pptm"]);
const CSV_FORMULA_PREFIX = /^[=+\-@\t\r]/;
const DEFAULT_FILENAME = "export";

export interface SanitizeFilenameOptions {
  maxLength?: number;
}

function truncatePreservingExtension(name: string, maxLength: number): string {
  if (name.length <= maxLength) return name;
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 && name.length - dot < maxLength ? name.slice(dot) : "";
  const stem = name.slice(0, dot > 0 && extension ? dot : name.length);
  const truncated = stem.slice(0, maxLength - extension.length).replace(TRAILING_DOTS_SPACES, "");
  return `${truncated}${extension}`;
}

export function sanitizeFilename(name: string, { maxLength = 150 }: SanitizeFilenameOptions = {}): string {
  let result = name.replace(FORBIDDEN_FILENAME_CHARS, "").replace(TRAILING_DOTS_SPACES, "");
  if (result === "") return DEFAULT_FILENAME;

  result = truncatePreservingExtension(result, maxLength);
  // Windows treats "CON.anything" as the device, so test the part before the first dot.
  if (WINDOWS_RESERVED.test(result.split(".")[0]?.trimEnd() ?? "")) {
    result = truncatePreservingExtension(`_${result}`, maxLength);
  }
  return result === "" ? DEFAULT_FILENAME : result;
}

export type CsvCell = string | number | boolean | null | undefined;

export function escapeCsvCell(value: CsvCell): string {
  if (value === null || value === undefined) return "";
  if (typeof value !== "string") return String(value);
  const neutralized = CSV_FORMULA_PREFIX.test(value) ? `'${value}` : value;
  if (neutralized !== value || /[",\r\n]/.test(neutralized)) {
    return `"${neutralized.replace(/"/g, '""')}"`;
  }
  return neutralized;
}

export function toCsv(rows: readonly (readonly CsvCell[])[]): string {
  return rows.map((row) => row.map(escapeCsvCell).join(",")).join("\r\n");
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function isMacroBearingFile(filename: string): boolean {
  const dot = filename.lastIndexOf(".");
  return dot >= 0 && MACRO_EXTENSIONS.has(filename.slice(dot).toLowerCase());
}
