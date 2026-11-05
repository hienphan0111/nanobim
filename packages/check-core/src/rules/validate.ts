import { FINDING_SEVERITIES } from "../triage.js";

export type RuleErrorCode =
  | "FIELD_INVALID"
  | "RULE_ID_INVALID"
  | "VERSION_INVALID"
  | "TEXT_EMPTY"
  | "SEVERITY_INVALID"
  | "WHEN_TOO_MANY"
  | "VALUES_OUT_OF_BOUNDS"
  | "RULES_OUT_OF_BOUNDS"
  | "DUPLICATE_RULE_ID"
  | "PATTERN_UNSAFE";

export interface RuleError {
  readonly ruleId: string | null;
  readonly path: string;
  readonly code: RuleErrorCode;
}

export type ValidationResult = { ok: true } | { ok: false; errors: RuleError[] };

export const MAX_RULES = 100;
export const MAX_WHEN = 5;
export const MAX_VALUES = 200;
export const MAX_PATTERN_LENGTH = 200;
export const MAX_QUANTIFIERS = 10;
export const MAX_REPEAT = 100;

// Copied from apps/desktop/src/renderer/pages/snapshot-form.ts (FIELD_PATTERN); check-core cannot import the renderer.
const FIELD_PATTERN =
  /^(?:builtin:[A-Z0-9_]+|shared:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const RULE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

const ESCAPES = new Set(["d", "w", "s", ".", "-", "/", "\\", "(", ")", "[", "]", "{", "}", "*", "+", "?", "|"]);

// shortcut: a subset grammar plus 256-char values stands in for a regex engine with step limits; revisit if rule authors need groups with quantifiers.
export function isSafePattern(pattern: unknown): boolean {
  if (typeof pattern !== "string" || pattern.length > MAX_PATTERN_LENGTH) return false;
  const chars = Array.from(pattern);
  if (chars.length > MAX_PATTERN_LENGTH) return false;
  let depth = 0;
  let quantifiers = 0;
  let quantifiable = false; // previous token is a literal, escape, `.` or class
  let i = 0;
  while (i < chars.length) {
    const c = chars[i]!;
    if (c === "\\") {
      const n = chars[i + 1];
      if (n === undefined || !ESCAPES.has(n)) return false;
      i += 2;
      quantifiable = true;
    } else if (c === "[") {
      i++;
      if (chars[i] === "^") i++;
      let count = 0;
      for (;;) {
        const d = chars[i];
        if (d === undefined) return false;
        if (d === "]") break;
        if (d === "[" || d === "^" || d === "$") return false;
        if (d === "\\") {
          const n = chars[i + 1];
          if (n === undefined || !ESCAPES.has(n)) return false;
          i += 2;
        } else {
          i++;
        }
        count++;
      }
      if (count === 0) return false;
      i++;
      quantifiable = true;
    } else if (c === "(") {
      if (chars[i + 1] === "?") {
        if (chars[i + 2] !== ":") return false;
        i += 3;
      } else {
        i++;
      }
      depth++;
      quantifiable = false;
    } else if (c === ")") {
      if (depth === 0) return false;
      depth--;
      i++;
      quantifiable = false;
    } else if (c === "|") {
      i++;
      quantifiable = false;
    } else if (c === "?" || c === "*" || c === "+") {
      if (!quantifiable || ++quantifiers > MAX_QUANTIFIERS) return false;
      i++;
      quantifiable = false;
    } else if (c === "{") {
      if (!quantifiable || ++quantifiers > MAX_QUANTIFIERS) return false;
      const end = i + 1 + chars.slice(i + 1).indexOf("}");
      if (end <= i) return false;
      const m = /^(\d{1,3})(?:(,)(\d{0,3}))?$/.exec(chars.slice(i + 1, end).join(""));
      if (!m) return false;
      const lo = Number(m[1]);
      const hi = m[2] === undefined ? lo : m[3] === "" ? lo : Number(m[3]);
      if (lo > MAX_REPEAT || hi > MAX_REPEAT || lo > hi) return false;
      i = end + 1;
      quantifiable = false;
    } else if (c === "}" || c === "]" || c === "^" || c === "$") {
      return false;
    } else {
      i++;
      quantifiable = true;
    }
  }
  return depth === 0;
}

/** Full-string RegExp, or null when the pattern is outside the safe grammar. */
export function compilePattern(pattern: string): RegExp | null {
  if (!isSafePattern(pattern)) return null;
  try {
    return new RegExp("^(?:" + pattern + ")$", "u");
  } catch {
    return null;
  }
}

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const isField = (v: unknown): boolean => typeof v === "string" && FIELD_PATTERN.test(v);
const isVersion = (v: unknown): boolean => typeof v === "number" && Number.isInteger(v) && v >= 1;
const isText = (v: unknown): boolean => typeof v === "string" && v.trim() !== "";

function valuesOk(v: unknown): boolean {
  return Array.isArray(v) && v.length >= 1 && v.length <= MAX_VALUES && v.every((x) => typeof x === "string");
}

/** Validates one rule. Error paths are prefixed with `rules[index]`. */
export function validateRule(rule: unknown, index = 0): RuleError[] {
  const base = `rules[${index}]`;
  const r: Rec = isRec(rule) ? rule : {};
  const ruleId = typeof r.ruleId === "string" ? r.ruleId : null;
  const errors: RuleError[] = [];
  const add = (path: string, code: RuleErrorCode): void => {
    errors.push({ ruleId, path: `${base}.${path}`, code });
  };
  if (!(typeof r.ruleId === "string" && RULE_ID_PATTERN.test(r.ruleId))) add("ruleId", "RULE_ID_INVALID");
  if (!isVersion(r.version)) add("version", "VERSION_INVALID");
  if (!isText(r.title)) add("title", "TEXT_EMPTY");
  if (!isText(r.message)) add("message", "TEXT_EMPTY");
  if (!(FINDING_SEVERITIES as readonly unknown[]).includes(r.severity)) add("severity", "SEVERITY_INVALID");

  if (r.when !== undefined) {
    if (!Array.isArray(r.when)) {
      add("when", "WHEN_TOO_MANY");
    } else {
      if (r.when.length > MAX_WHEN) add("when", "WHEN_TOO_MANY");
      r.when.forEach((p: unknown, j) => {
        const pr: Rec = isRec(p) ? p : {};
        if (!isField(pr.field)) add(`when[${j}].field`, "FIELD_INVALID");
        switch (pr.op) {
          case "EQUALS":
            if (typeof pr.value !== "string") add(`when[${j}].value`, "VALUES_OUT_OF_BOUNDS");
            break;
          case "IN":
            if (!valuesOk(pr.values)) add(`when[${j}].values`, "VALUES_OUT_OF_BOUNDS");
            break;
          case "NOT_EMPTY":
          case "EMPTY":
            break;
          default:
            add(`when[${j}].op`, "FIELD_INVALID");
        }
      });
    }
  }

  const c: Rec = isRec(r.check) ? r.check : {};
  if (!isField(c.field)) add("check.field", "FIELD_INVALID");
  switch (c.kind) {
    case "REQUIRED":
    case "UNIQUE":
      break;
    case "ENUM":
      if (!valuesOk(c.allowed)) add("check.allowed", "VALUES_OUT_OF_BOUNDS");
      break;
    case "PATTERN":
      if (!isSafePattern(c.pattern)) add("check.pattern", "PATTERN_UNSAFE");
      break;
    default:
      add("check.kind", "FIELD_INVALID");
  }
  return errors;
}

/** Pure validator; never throws on malformed input. */
export function validateRuleset(ruleset: unknown): ValidationResult {
  const errors: RuleError[] = [];
  const s: Rec = isRec(ruleset) ? ruleset : {};
  if (!isText(s.rulesetId)) errors.push({ ruleId: null, path: "rulesetId", code: "TEXT_EMPTY" });
  if (!isVersion(s.version)) errors.push({ ruleId: null, path: "version", code: "VERSION_INVALID" });
  if (!isText(s.title)) errors.push({ ruleId: null, path: "title", code: "TEXT_EMPTY" });
  if (!Array.isArray(s.rules) || s.rules.length < 1 || s.rules.length > MAX_RULES) {
    errors.push({ ruleId: null, path: "rules", code: "RULES_OUT_OF_BOUNDS" });
  }
  if (Array.isArray(s.rules)) {
    const seen = new Set<string>();
    s.rules.forEach((rule: unknown, i) => {
      errors.push(...validateRule(rule, i));
      const id = isRec(rule) ? rule.ruleId : undefined;
      if (typeof id === "string") {
        if (seen.has(id)) errors.push({ ruleId: id, path: `rules[${i}].ruleId`, code: "DUPLICATE_RULE_ID" });
        seen.add(id);
      }
    });
  }
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}
