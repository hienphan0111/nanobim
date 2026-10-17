import type { FieldError } from "@mach-bim/contracts/browser";

export type TransitionErrorMessageKey =
  | "issue.transition.forbidden"
  | "issue.transition.conflict"
  | "issue.transition.invalid"
  | "issue.transition.failed";

export interface TransitionErrorResult {
  statusCode: number;
  error: {
    code: string;
    message?: string;
    retryable?: boolean;
    fieldErrors?: FieldError[];
  };
}

export interface TransitionErrorDescription {
  messageKey: TransitionErrorMessageKey;
  /** The server's stable error code, passed through untouched. */
  code: string;
  fieldErrors: FieldError[];
}

// Maps a failed shared.transitionIssue response to a UI message key.
// The server decides; nothing here predicts whether a transition is allowed.
export function describeTransitionError(result: TransitionErrorResult): TransitionErrorDescription {
  return {
    messageKey: messageKeyFor(result.statusCode),
    code: result.error.code,
    fieldErrors: result.error.fieldErrors ?? [],
  };
}

function messageKeyFor(statusCode: number): TransitionErrorMessageKey {
  switch (statusCode) {
    case 403:
      return "issue.transition.forbidden";
    case 409:
      return "issue.transition.conflict";
    case 422:
      return "issue.transition.invalid";
    default:
      return "issue.transition.failed";
  }
}
