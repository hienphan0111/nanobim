import { validate } from "@mach-bim/contracts/browser";

export type ExecuteBlockReason = { key: "approval.invalid" | "approval.expired" | "approval.planChanged" };

export interface ExecuteBlockInput {
  approval: unknown;
  currentPlanHash: string;
  now: number;
}

interface ApprovalLike {
  planHash: string;
  expiresAt: string;
}

function isApproval(value: unknown): value is ApprovalLike {
  return validate("approval", value).ok;
}

/** UI hint only: null does not mean the server will accept execution. */
export function executeBlockReason({ approval, currentPlanHash, now }: ExecuteBlockInput): ExecuteBlockReason | null {
  if (!isApproval(approval)) return { key: "approval.invalid" };
  // The schema accepts leap seconds (":60") that Date.parse rejects; fail closed rather than never expire.
  const expiresAtMs = Date.parse(approval.expiresAt);
  if (Number.isNaN(expiresAtMs)) return { key: "approval.invalid" };
  if (now >= expiresAtMs) return { key: "approval.expired" };
  if (approval.planHash !== currentPlanHash) return { key: "approval.planChanged" };
  return null;
}

export function approvalRemainingMs(approval: { expiresAt: string }, now: number): number {
  const remaining = Date.parse(approval.expiresAt) - now;
  return Number.isNaN(remaining) ? 0 : Math.max(0, remaining);
}
