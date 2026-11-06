// shortcut: local-only rule results; server check runs (R2-MODEL-03) and triage (R2-MODEL-04) replace this.
import type { FindingSeverity, FindingStatus } from "../triage.js";
import { compilePattern, type PatternMatcher } from "./pattern.js";
import type { FieldId, Predicate, RuleVersion, Ruleset } from "./types.js";
import { validateRule } from "./validate.js";

export const REASON_CODES = [
  "RULE_INVALID",
  "FIELD_NOT_IN_SNAPSHOT",
  "TIMEOUT",
  "CONDITION_FALSE",
  "PARAMETER_ABSENT",
  "EMPTY_VALUE",
  "UNSUPPORTED_VALUE_TYPE",
  "VALUE_TOO_LONG",
  "PARTIAL_SCOPE",
] as const;
export type ReasonCode = (typeof REASON_CODES)[number];

/** Temporary placeholder reason; the UNIQUE issue replaces it. Not part of REASON_CODES. */
export const UNIQUE_PENDING = "UNIQUE_PENDING";
export type RowReason = ReasonCode | typeof UNIQUE_PENDING;

export const MAX_VALUE_LENGTH = 256;
export const DEFAULT_BUDGET_MS = 2000;

export interface ElementParameter {
  readonly parameterIdentity: string;
  readonly value: unknown;
  readonly unit?: string;
}
export interface EvalElement {
  readonly uniqueId: string;
  readonly documentKey: string;
  readonly linkInstancePath?: unknown;
  readonly parameters: readonly ElementParameter[];
}
export interface EvaluateInput {
  readonly snapshotState: "COMPLETE" | "PARTIAL";
  readonly fields: readonly FieldId[];
  readonly coverage?: unknown;
  readonly elements: readonly EvalElement[];
}
export interface EvaluateOptions {
  readonly now: () => number;
  readonly budgetMs?: number;
}

export type Expected =
  | { readonly kind: "REQUIRED" }
  | { readonly kind: "ENUM"; readonly allowed: readonly string[] }
  | { readonly kind: "PATTERN"; readonly pattern: string }
  | { readonly kind: "UNIQUE" };
export type Actual = unknown;

export interface RuleRow {
  readonly ruleId: string;
  readonly ruleVersion: number;
  readonly uniqueId: string;
  readonly documentKey: string;
  readonly status: FindingStatus;
  readonly severity: FindingSeverity;
  readonly actual: Actual;
  readonly expected: Expected;
  readonly reason?: RowReason;
  readonly relatedUniqueIds?: readonly string[];
}

export interface EvaluateResult {
  readonly rows: RuleRow[];
  readonly timedOut: boolean;
}

const ABSENT = { absent: true } as const;
const isEmpty = (v: unknown): boolean => v === null || (typeof v === "string" && v.trim() === "");

function paramMap(el: EvalElement): Map<string, unknown> {
  const m = new Map<string, unknown>();
  const params: unknown = el?.parameters;
  if (!Array.isArray(params)) return m;
  for (const p of params) {
    if (typeof p !== "object" || p === null) continue;
    const id = (p as { parameterIdentity?: unknown }).parameterIdentity;
    if (typeof id !== "string" || m.has(id)) continue;
    m.set(id, (p as { value?: unknown }).value);
  }
  return m;
}

function predicateHolds(p: Predicate, params: Map<string, unknown>): boolean {
  if (!params.has(p.field)) return false;
  const v = params.get(p.field);
  switch (p.op) {
    case "EQUALS":
      return typeof v === "string" && v === p.value;
    case "IN":
      return typeof v === "string" && p.values.includes(v);
    case "NOT_EMPTY":
      return !isEmpty(v);
    case "EMPTY":
      return isEmpty(v);
  }
}

function expectedOf(rule: RuleVersion): Expected {
  const c = rule.check as { kind?: unknown; allowed?: unknown; pattern?: unknown } | undefined;
  switch (c?.kind) {
    case "ENUM":
      return { kind: "ENUM", allowed: Array.isArray(c.allowed) ? (c.allowed as string[]) : [] };
    case "PATTERN":
      return { kind: "PATTERN", pattern: typeof c.pattern === "string" ? c.pattern : "" };
    case "UNIQUE":
      return { kind: "UNIQUE" };
    default:
      return { kind: "REQUIRED" };
  }
}

export function evaluateRuleset(ruleset: Ruleset, input: EvaluateInput, opts: EvaluateOptions): EvaluateResult {
  const budgetMs = opts.budgetMs ?? DEFAULT_BUDGET_MS;
  const start = opts.now();
  const fieldSet = new Set(input.fields);
  const elements = Array.isArray(input.elements) ? input.elements : [];
  const maps = elements.map(paramMap);
  const rows: RuleRow[] = [];
  let timedOut = false;

  for (const [ruleIndex, rule] of ruleset.rules.entries()) {
    const invalid = validateRule(rule, ruleIndex).length > 0;
    const expected = expectedOf(rule);
    const checkField = rule?.check?.field;
    const fieldsRead: unknown[] = [checkField];
    if (!invalid) for (const p of rule.when ?? []) fieldsRead.push(p.field);
    const fieldMissing = invalid ? false : fieldsRead.some((f) => !fieldSet.has(f as FieldId));
    let matcher: PatternMatcher | null = null;
    if (!invalid && rule.check.kind === "PATTERN") matcher = compilePattern(rule.check.pattern);
    const patternBroken = !invalid && rule.check.kind === "PATTERN" && matcher === null;

    for (const [i, el] of elements.entries()) {
      const params = maps[i] as Map<string, unknown>;
      const base = {
        ruleId: rule?.ruleId,
        ruleVersion: rule?.version,
        uniqueId: el?.uniqueId,
        documentKey: el?.documentKey,
        severity: rule?.severity,
        expected,
      };
      const row = (status: FindingStatus, actual: Actual, reason?: RowReason): void => {
        rows.push({ ...base, status, actual, ...(reason ? { reason } : {}) } as RuleRow);
      };
      const actualOf = (): Actual => (!invalid && params.has(checkField) ? params.get(checkField) : ABSENT);

      if (timedOut) {
        row("NOT_EVALUATED", actualOf(), "TIMEOUT");
        continue;
      }
      if (invalid) {
        row("NOT_EVALUATED", ABSENT, "RULE_INVALID");
        continue;
      }
      if (patternBroken) {
        row("NOT_EVALUATED", actualOf(), "RULE_INVALID");
        continue;
      }
      if (fieldMissing) {
        row("NOT_EVALUATED", actualOf(), "FIELD_NOT_IN_SNAPSHOT");
        continue;
      }
      if (opts.now() - start > budgetMs) {
        timedOut = true;
        row("NOT_EVALUATED", actualOf(), "TIMEOUT");
        continue;
      }
      const actual = actualOf();
      if (!(rule.when ?? []).every((p) => predicateHolds(p, params))) {
        row("NOT_APPLICABLE", actual, "CONDITION_FALSE");
        continue;
      }
      if (!params.has(checkField)) {
        row("NOT_APPLICABLE", actual, "PARAMETER_ABSENT");
        continue;
      }
      const v = params.get(checkField);
      const check = rule.check;
      if (check.kind === "REQUIRED") {
        row(isEmpty(v) ? "FAIL" : "PASS", actual);
      } else if (check.kind === "UNIQUE") {
        row("NOT_EVALUATED", actual, UNIQUE_PENDING);
      } else {
        if (isEmpty(v)) row("NOT_APPLICABLE", actual, "EMPTY_VALUE");
        else if (typeof v !== "string") row("NOT_EVALUATED", actual, "UNSUPPORTED_VALUE_TYPE");
        else if (v.length > MAX_VALUE_LENGTH) row("NOT_EVALUATED", actual, "VALUE_TOO_LONG");
        else {
          const ok = check.kind === "ENUM" ? check.allowed.includes(v) : (matcher as PatternMatcher).test(v);
          row(ok ? "PASS" : "FAIL", actual);
        }
      }
    }
  }
  return { rows, timedOut };
}
