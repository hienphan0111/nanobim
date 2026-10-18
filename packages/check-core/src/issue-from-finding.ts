import type { Finding } from "./triage.js";

export type FindingDataSource = "LIVE" | "DEMO" | "CACHED";

/**
 * Where the finding came from; DEMO and unavailable sources must never create issues.
 * Required with no default so a caller that forgets it cannot silently pass as LIVE.
 */
export interface FindingProvenance {
  readonly dataSource: FindingDataSource;
  readonly sourceAvailable: boolean;
}

export type IssueCreationBlock = "SOURCE_UNAVAILABLE" | "DEMO_DATA" | "NOT_A_FAILURE" | "NO_EVIDENCE";

export type IssueCreationCheck =
  | { readonly ok: true }
  /** Allowed only with a non-empty reason; the fingerprint duplicate check stays server-side. */
  | { readonly ok: true; readonly warn: "ALREADY_LINKED"; readonly requiresReason: true }
  | { readonly ok: false; readonly reason: IssueCreationBlock };

export function canCreateIssueFromFinding(
  finding: Pick<Finding, "status" | "issueId" | "evidenceRevisionIds">,
  provenance: FindingProvenance,
): IssueCreationCheck {
  if (!provenance.sourceAvailable) return { ok: false, reason: "SOURCE_UNAVAILABLE" };
  if (provenance.dataSource === "DEMO") return { ok: false, reason: "DEMO_DATA" };
  if (finding.status !== "FAIL") return { ok: false, reason: "NOT_A_FAILURE" };
  if (finding.evidenceRevisionIds.length === 0) return { ok: false, reason: "NO_EVIDENCE" };
  if (finding.issueId !== null) return { ok: true, warn: "ALREADY_LINKED", requiresReason: true };
  return { ok: true };
}

export type ConfirmIssueResult =
  | { readonly ok: true; readonly reason?: string }
  | { readonly ok: false; readonly reason: IssueCreationBlock | "REASON_REQUIRED" };

/** Applies a check plus the caller's override reason; a warning needs a non-blank reason. */
export function confirmIssueCreation(check: IssueCreationCheck, overrideReason?: string): ConfirmIssueResult {
  if (!check.ok) return { ok: false, reason: check.reason };
  if ("warn" in check) {
    const reason = overrideReason?.trim();
    if (!reason) return { ok: false, reason: "REASON_REQUIRED" };
    return { ok: true, reason };
  }
  return { ok: true };
}
