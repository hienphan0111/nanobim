/**
 * Network/token action matrix (PRD ch. 14, "Offline và recovery").
 * UX/preflight gating only: the server and the agent still validate.
 */
export type OfflineAction =
  | "VIEW_CACHE"
  | "SAVE_DRAFT"
  | "ISSUE_MUTATION"
  | "REVIT_CAPTURE_FOCUS"
  | "DOWNLOAD_NEW_BYTES"
  | "LOGOUT";

export interface OfflineState {
  online: boolean;
  tokenValid: boolean;
  cacheWithinTtl: boolean;
  localSessionValid: boolean;
  /** Cache policy permits offline reads (14:69). */
  policyAllowsCache: boolean;
  /** The agent has ACKed the local draft. */
  draftAcked: boolean;
}

export interface ActionDecision {
  allowed: boolean;
  banner?: "STALE" | "SIGN_IN_REQUIRED";
  queueToOutbox?: boolean;
  /** UNSENT only once the agent ACKed the draft; otherwise DIRTY. */
  draftLabel?: "UNSENT" | "DIRTY" | "LOCAL_ONLY";
  revokeDeferred?: boolean;
  backgroundRefresh?: boolean;
}

export function evaluateAction(action: OfflineAction, state: OfflineState): ActionDecision {
  if (action === "LOGOUT") {
    if (!state.online) return { allowed: true, revokeDeferred: true };
    return state.tokenValid ? { allowed: true } : { allowed: true, banner: "SIGN_IN_REQUIRED" };
  }

  const cacheReadable = state.cacheWithinTtl && state.policyAllowsCache;

  // Online + invalid token is treated as the expired-token column.
  if (!state.tokenValid) {
    const banner = "SIGN_IN_REQUIRED" as const;
    switch (action) {
      case "VIEW_CACHE":
        return { allowed: cacheReadable, banner };
      case "SAVE_DRAFT":
        // LOCAL_ONLY, not UNSENT: UNSENT requires an agent ACK.
        return { allowed: true, banner, draftLabel: "LOCAL_ONLY" };
      case "ISSUE_MUTATION":
        return { allowed: false, banner, queueToOutbox: false };
      default:
        return { allowed: false, banner };
    }
  }

  if (state.online) {
    return action === "VIEW_CACHE"
      ? { allowed: true, backgroundRefresh: true }
      : { allowed: true };
  }

  // Offline with a valid token.
  switch (action) {
    case "VIEW_CACHE":
      return cacheReadable ? { allowed: true, banner: "STALE" } : { allowed: false };
    case "SAVE_DRAFT":
      return { allowed: true, draftLabel: state.draftAcked ? "UNSENT" : "DIRTY" };
    case "ISSUE_MUTATION":
      return { allowed: false, queueToOutbox: true, draftLabel: state.draftAcked ? "UNSENT" : "DIRTY" };
    case "REVIT_CAPTURE_FOCUS":
      return { allowed: state.localSessionValid && cacheReadable };
    case "DOWNLOAD_NEW_BYTES":
      return { allowed: false };
  }
}
