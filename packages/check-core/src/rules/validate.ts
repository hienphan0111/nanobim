import { FINDING_SEVERITIES } from "../triage.js";
import { compilePattern, type PatternMatcher } from "./pattern.js";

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

// Copied from apps/desktop/src/renderer/pages/snapshot-form.ts (FIELD_PATTERN); check-core cannot import the renderer.
const FIELD_PATTERN =
  /^(?:builtin:[A-Z0-9_]+|shared:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const RULE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const isField = (v: unknown): boolean => typeof v === "string" && FIELD_PATTERN.test(v);
const isVersion = (v: unknown): boolean => typeof v === "number" && Number.isInteger(v) && v >= 1;
const isText = (v: unknown): boolean => typeof v === "string" && v.trim() !== "";

function valuesOk(v: unknown): boolean {
  if (!Array.isArray(v) || v.length < 1 || v.length > MAX_VALUES) return false;
  // Iteration visits holes as undefined, so sparse lists cannot pass validation.
  for (const value of v) if (typeof value !== "string") return false;
  return true;
}

/** Validates one rule. Error paths are prefixed with `rules[index]`. */
export function validateRule(rule: unknown, index = 0): RuleError[] {
  return validateRuleWithPattern(rule, index).errors;
}

/** Retains the matcher built during validation so evaluation need not compile it again. */
export function validateRuleWithPattern(rule: unknown, index = 0): {
  errors: RuleError[];
  matcher: PatternMatcher | null;
} {
  const base = `rules[${index}]`;
  const r: Rec = isRec(rule) ? rule : {};
  const ruleId = typeof r.ruleId === "string" ? r.ruleId : null;
  const errors: RuleError[] = [];
  let matcher: PatternMatcher | null = null;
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
    } else if (r.when.length > MAX_WHEN) {
      add("when", "WHEN_TOO_MANY");
    } else {
      for (const [j, p] of r.when.entries()) {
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
      }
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
      matcher = typeof c.pattern === "string" ? compilePattern(c.pattern) : null;
      if (matcher === null) add("check.pattern", "PATTERN_UNSAFE");
      break;
    default:
      add("check.kind", "FIELD_INVALID");
  }
  return { errors, matcher };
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
  if (Array.isArray(s.rules) && s.rules.length <= MAX_RULES) {
    const seen = new Set<string>();
    for (const [i, rule] of s.rules.entries()) {
      errors.push(...validateRule(rule, i));
      const id = isRec(rule) ? rule.ruleId : undefined;
      if (typeof id === "string") {
        if (seen.has(id)) errors.push({ ruleId: id, path: `rules[${i}].ruleId`, code: "DUPLICATE_RULE_ID" });
        seen.add(id);
      }
    }
  }
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}
