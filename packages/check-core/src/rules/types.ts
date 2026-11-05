import type { FindingSeverity } from "../triage.js";

/** `builtin:<NAME>` or `shared:<lowercase guid>`, same format as the snapshot request. */
export type FieldId = string;

export type Predicate =
  | { readonly field: FieldId; readonly op: "EQUALS"; readonly value: string }
  | { readonly field: FieldId; readonly op: "IN"; readonly values: readonly string[] }
  | { readonly field: FieldId; readonly op: "NOT_EMPTY" }
  | { readonly field: FieldId; readonly op: "EMPTY" };

export type Check =
  | { readonly kind: "REQUIRED"; readonly field: FieldId }
  | { readonly kind: "ENUM"; readonly field: FieldId; readonly allowed: readonly string[] }
  | { readonly kind: "PATTERN"; readonly field: FieldId; readonly pattern: string }
  | { readonly kind: "UNIQUE"; readonly field: FieldId };

export interface RuleVersion {
  readonly ruleId: string;
  readonly version: number;
  readonly title: string;
  readonly message: string;
  readonly severity: FindingSeverity;
  readonly when?: readonly Predicate[];
  readonly check: Check;
}

export interface Ruleset {
  readonly rulesetId: string;
  readonly version: number;
  readonly title: string;
  readonly rules: readonly RuleVersion[];
}
