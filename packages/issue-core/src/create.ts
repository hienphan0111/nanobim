import { validate } from "@mach-bim/contracts/browser";

export type Severity = "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";

export type SourceRef =
  | { kind: "MODEL"; snapshotId: string; bindingId: string }
  | { kind: "DOCUMENT"; documentRevisionId: string; pageIndex: number }
  | { kind: "GENERAL" };

export interface IssueCreate {
  title: string;
  description: string;
  severity: Severity;
  assigneeId: string;
  dueDate?: string;
  source: SourceRef;
  viewpointId?: string;
  findingId?: string;
}

export interface IssueCreateError {
  path: string;
  code: string;
}

export type ValidateIssueCreateResult =
  | { ok: true; value: IssueCreate }
  | { ok: false; errors: IssueCreateError[] };

const KIND_FIELDS = {
  MODEL: ["snapshotId", "bindingId"],
  DOCUMENT: ["documentRevisionId", "pageIndex"],
  GENERAL: [],
} as const;
const ALL_SOURCE_FIELDS = ["snapshotId", "bindingId", "documentRevisionId", "pageIndex"] as const;

/**
 * Non-authoritative preflight: checks the issue-create.json shape, the SourceRef
 * union and cross-kind fields. Membership, member.write and evidence readiness
 * are decided by the server and deliberately not checked here.
 */
export function validateIssueCreate(input: unknown): ValidateIssueCreateResult {
  const schema = validate("issue-create", input);
  if (!schema.ok) {
    return { ok: false, errors: schema.errors.map(({ path, code }) => ({ path, code })) };
  }
  // The schema guarantees an object with a `source` object of a known kind.
  const value = input as IssueCreate;
  const source: Record<string, unknown> = { ...value.source };
  const allowed: readonly string[] = KIND_FIELDS[value.source.kind];
  const errors: IssueCreateError[] = [];
  for (const field of allowed) {
    if (source[field] === undefined) errors.push({ path: `/source/${field}`, code: "required" });
  }
  for (const field of ALL_SOURCE_FIELDS) {
    if (!allowed.includes(field) && field in source) {
      errors.push({ path: `/source/${field}`, code: "crossKind" });
    }
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value };
}
