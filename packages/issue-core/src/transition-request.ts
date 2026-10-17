import { validate } from "@mach-bim/contracts/browser";

// The server owns the transition rules; this only checks the request shape
// against issue-transition.json so the UI can show field errors early.
export interface TransitionInput {
  note?: string;
  evidenceRevisionIds?: string[];
  repairRevisionId?: string;
  newAssigneeId?: string;
}

export interface TransitionRequest {
  issueId: string;
  body: Record<string, unknown>;
}

export interface TransitionFieldError {
  path: string;
  code: string;
}

export type BuildTransitionResult =
  | { ok: true; request: TransitionRequest }
  | { ok: false; errors: TransitionFieldError[] };

export function buildTransitionRequest(
  issueId: string,
  target: string,
  input: TransitionInput,
): BuildTransitionResult {
  const body: Record<string, unknown> = { ...input, action: target };
  const result = validate("issue-transition", body);
  if (!result.ok) {
    return { ok: false, errors: result.errors.map(({ path, code }) => ({ path, code })) };
  }
  return { ok: true, request: { issueId, body } };
}
