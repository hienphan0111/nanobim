import { validate } from "@mach-bim/contracts/browser";
import type { FieldError } from "@mach-bim/contracts/browser";

export interface ApprovalRequestInput {
  decision: string;
  revisionId: string;
  note: string;
}

export type ApprovalRequestResult =
  | { ok: true; body: { decision: string; revisionId: string; note: string } }
  | { ok: false; errors: FieldError[] };

/** Display-only slice of `project-reference.json`; the server owns transitions. */
export interface ReferenceLike {
  state: string;
}

/** Trims the note, then validates the body against `approval-decision`. */
export function buildReferenceApprovalRequest(input: ApprovalRequestInput): ApprovalRequestResult {
  const body = { decision: input.decision, revisionId: input.revisionId, note: input.note.trim() };
  const result = validate("approval-decision", body);
  return result.ok ? { ok: true, body } : { ok: false, errors: result.errors };
}

/** Whether to show Approve/Reject; no role check, the server returns 403. */
export function canShowApproveActions(reference: ReferenceLike): boolean {
  return reference.state === "IN_REVIEW";
}

export function knowledgeBadge(reference: ReferenceLike): "published" | "notPublished" {
  return reference.state === "APPROVED_ACTIVE" ? "published" : "notPublished";
}
