// shortcut: local-only rule results; server check runs (R2-MODEL-03) and triage (R2-MODEL-04) replace this.
import type { FindingSeverity, FindingStatus } from "../triage.js";
import type { FieldId, Predicate, RuleVersion, Ruleset } from "./types.js";
import { validateRuleWithPattern } from "./validate.js";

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

export type RowReason = ReasonCode;
export const MAX_RELATED = 20;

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

export interface RuleSummary {
  readonly ruleId: string;
  readonly ruleVersion: number;
  readonly title: string;
  readonly severity: FindingSeverity;
  readonly counts: Record<FindingStatus, number>;
}
export interface RunStatus {
  readonly status: "COMPLETE" | "PARTIAL";
  readonly reasons: ("SNAPSHOT_PARTIAL" | "TIMEOUT")[];
}
export interface EvaluateResult {
  readonly rows: RuleRow[];
  readonly timedOut: boolean;
  readonly summary: RuleSummary[];
  readonly run: RunStatus;
  readonly coverage: {
    readonly elements: unknown;
    readonly rules: { readonly rules: number; readonly evaluatedRows: number; readonly notEvaluatedRows: number };
  };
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
  const c = rule?.check as { kind?: unknown; allowed?: unknown; pattern?: unknown } | undefined;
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

function resolveUnique(
  rows: RuleRow[],
  candidates: readonly { index: number; key: string; uniqueId: string }[],
  snapshotState: "COMPLETE" | "PARTIAL",
  timedOut: boolean,
): void {
  const groups = new Map<string, { index: number; uniqueId: string }[]>();
  for (const c of candidates) {
    const g = groups.get(c.key);
    if (g) g.push(c);
    else groups.set(c.key, [c]);
  }
  for (const g of groups.values()) {
    for (const [i, c] of g.entries()) {
      const prev = rows[c.index]!;
      if (g.length > 1) {
        const related: string[] = [];
        for (const [j, o] of g.entries()) {
          if (j === i) continue;
          related.push(o.uniqueId);
          if (related.length >= MAX_RELATED) break;
        }
        rows[c.index] = { ...prev, status: "FAIL", relatedUniqueIds: related };
      } else if (timedOut) {
        rows[c.index] = { ...prev, status: "NOT_EVALUATED", reason: "TIMEOUT" };
      } else if (snapshotState !== "COMPLETE") {
        rows[c.index] = { ...prev, status: "NOT_EVALUATED", reason: "PARTIAL_SCOPE" };
      } else {
        rows[c.index] = { ...prev, status: "PASS" };
      }
    }
  }
}

export function evaluateRuleset(ruleset: Ruleset, input: EvaluateInput, opts: EvaluateOptions): EvaluateResult {
  const budgetMs = opts.budgetMs ?? DEFAULT_BUDGET_MS;
  const start = opts.now();
  const fieldSet = new Set(input.fields);
  const elements = Array.isArray(input.elements) ? input.elements : [];
  const preparedElements = Array.from(elements, (el) => ({ el, params: paramMap(el) }));
  const rows: RuleRow[] = [];
  const summary: RuleSummary[] = [];
  let timedOut = false;

  for (const [ruleIndex, rule] of ruleset.rules.entries()) {
    const { errors, matcher } = validateRuleWithPattern(rule, ruleIndex);
    const invalid = errors.length > 0;
    const expected = expectedOf(rule);
    const checkField = rule?.check?.field;
    const fieldsRead: unknown[] = [checkField];
    if (!invalid) for (const p of rule.when ?? []) fieldsRead.push(p.field);
    const ruleStart = rows.length;
    const uniqueCandidates: { index: number; key: string; uniqueId: string }[] = [];
    let uniqueTimedOut = false;
    const fieldMissing = invalid ? false : fieldsRead.some((f) => !fieldSet.has(f as FieldId));

    for (const { el, params } of preparedElements) {
      const base = {
        ruleId: rule?.ruleId,
        ruleVersion: rule?.version,
        uniqueId: el?.uniqueId,
        documentKey: el?.documentKey,
        severity: rule?.severity,
        expected,
      };
      const row = (status: FindingStatus, actual: Actual, reason?: RowReason): void => {
        rows.push({ ...base, status, actual, ...(reason ? { reason } : {}) });
      };
      const actualOf = (): Actual => (params.has(checkField) ? params.get(checkField) : ABSENT);

      if (timedOut) {
        uniqueTimedOut = true;
        row("NOT_EVALUATED", actualOf(), "TIMEOUT");
        continue;
      }
      if (invalid) {
        row("NOT_EVALUATED", actualOf(), "RULE_INVALID");
        continue;
      }
      if (fieldMissing) {
        row("NOT_EVALUATED", actualOf(), "FIELD_NOT_IN_SNAPSHOT");
        continue;
      }
      if (opts.now() - start > budgetMs) {
        timedOut = true;
        uniqueTimedOut = true;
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
        if (isEmpty(v)) row("NOT_APPLICABLE", actual, "EMPTY_VALUE");
        else if (typeof v !== "string") row("NOT_EVALUATED", actual, "UNSUPPORTED_VALUE_TYPE");
        else if (v.length > MAX_VALUE_LENGTH) row("NOT_EVALUATED", actual, "VALUE_TOO_LONG");
        else {
          uniqueCandidates.push({
            index: rows.length,
            key: JSON.stringify([el.documentKey, el.linkInstancePath ?? null, v.trim()]),
            uniqueId: el.uniqueId,
          });
          row("NOT_EVALUATED", actual);
        }
      } else {
        if (isEmpty(v)) row("NOT_APPLICABLE", actual, "EMPTY_VALUE");
        else if (typeof v !== "string") row("NOT_EVALUATED", actual, "UNSUPPORTED_VALUE_TYPE");
        else if (v.length > MAX_VALUE_LENGTH) row("NOT_EVALUATED", actual, "VALUE_TOO_LONG");
        else if (check.kind === "ENUM") row(check.allowed.includes(v) ? "PASS" : "FAIL", actual);
        else if (matcher !== null) row(matcher.test(v) ? "PASS" : "FAIL", actual);
        else row("NOT_EVALUATED", actual, "RULE_INVALID");
      }
    }
    resolveUnique(rows, uniqueCandidates, input.snapshotState, uniqueTimedOut);
    const counts: Record<FindingStatus, number> = { PASS: 0, FAIL: 0, NOT_APPLICABLE: 0, NOT_EVALUATED: 0 };
    for (let i = ruleStart; i < rows.length; i++) counts[rows[i]!.status]++;
    summary.push({ ruleId: rule?.ruleId, ruleVersion: rule?.version, title: rule?.title, severity: rule?.severity, counts });
  }
  const reasons: RunStatus["reasons"] = [];
  if (input.snapshotState === "PARTIAL") reasons.push("SNAPSHOT_PARTIAL");
  if (timedOut) reasons.push("TIMEOUT");
  let evaluatedRows = 0;
  let notEvaluatedRows = 0;
  for (const r of rows) {
    if (r.status === "PASS" || r.status === "FAIL") evaluatedRows++;
    else if (r.status === "NOT_EVALUATED") notEvaluatedRows++;
  }
  return {
    rows,
    timedOut,
    summary,
    run: { status: reasons.length === 0 ? "COMPLETE" : "PARTIAL", reasons },
    coverage: { elements: input.coverage, rules: { rules: ruleset.rules.length, evaluatedRows, notEvaluatedRows } },
  };
}
