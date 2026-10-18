/**
 * Offline entitlement evaluation (PRD ch. 14 "Entitlement và license", DEC2-18 interim).
 * Derives UI state from an already-verified EntitlementPolicy (signature checks and
 * storage live in main). Grace is judged against the signed token `exp` and the last
 * online check, never the renderer clock alone.
 */
export type LicenseState = "ACTIVE" | "GRACE" | "EXPIRED" | "NO_SEAT";

export interface EntitlementPolicyInput {
  tenantId: string;
  /** State as last reported by the server. */
  state: LicenseState;
  modules: { moduleId: string; enabled: boolean; reasonCode?: string }[];
  /** Signed license token expiry (ISO 8601). */
  exp: string;
  /** Local clock time at the last successful online check (ISO 8601); not the server clock. */
  checkedAt: string;
}

export interface LicenseOptions {
  /** Offline grace from `checkedAt`; interim 14 days. */
  graceMs?: number;
  /** Online recheck cadence; interim 24 hours. */
  recheckMs?: number;
  /** Modules to report even when absent from the policy (they come back disabled). */
  knownModules?: readonly string[];
}

export interface LicenseAllows {
  newJobs: boolean;
  mutations: boolean;
  readEvidence: boolean;
  export: boolean;
  reconcile: boolean;
}

export interface ModuleRight {
  enabled: boolean;
  /** Server reasonCode, shown by the UI when disabled. */
  reason?: string;
}

export interface LicenseEvaluation {
  state: LicenseState;
  recheckDue: boolean;
  allows: LicenseAllows;
  modules: Record<string, ModuleRight>;
}

export const DEFAULT_GRACE_MS = 14 * 24 * 60 * 60 * 1000;
export const DEFAULT_RECHECK_MS = 24 * 60 * 60 * 1000;
/** Tolerated client clock lag behind `checkedAt` before treating it as rollback tampering. */
export const CLOCK_SKEW_TOLERANCE_MS = 5000;

export const MODULE_NOT_LICENSED = "MODULE_NOT_LICENSED";
export const MODULE_DISABLED = "MODULE_DISABLED";

function allowsFor(state: LicenseState): LicenseAllows {
  const active = state === "ACTIVE" || state === "GRACE";
  // Reading, export and reconcile never depend on the license; running work is not cut.
  return { newJobs: active, mutations: active, readEvidence: true, export: true, reconcile: true };
}

function moduleRights(
  policy: EntitlementPolicyInput,
  known: readonly string[] | undefined,
): Record<string, ModuleRight> {
  const out: Record<string, ModuleRight> = {};
  for (const id of known ?? []) out[id] = { enabled: false, reason: MODULE_NOT_LICENSED };
  for (const m of policy.modules) {
    out[m.moduleId] = m.enabled
      ? { enabled: true }
      : { enabled: false, reason: m.reasonCode ?? MODULE_DISABLED };
  }
  return out;
}

export function evaluateEntitlement(
  policy: EntitlementPolicyInput,
  now: Date,
  options: LicenseOptions = {},
): LicenseEvaluation {
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const recheckMs = options.recheckMs ?? DEFAULT_RECHECK_MS;
  const nowMs = now.getTime();
  const checkedMs = Date.parse(policy.checkedAt);
  const expMs = Date.parse(policy.exp);
  const modules = moduleRights(policy, options.knownModules);
  const result = (state: LicenseState, recheckDue: boolean): LicenseEvaluation => ({
    state,
    recheckDue,
    allows: allowsFor(state),
    modules,
  });

  // Fail closed: unparseable times or a clock more than the skew tolerance earlier than checkedAt (tampering).
  if (Number.isNaN(nowMs) || Number.isNaN(checkedMs) || Number.isNaN(expMs) || nowMs < checkedMs - CLOCK_SKEW_TOLERANCE_MS) {
    return result("EXPIRED", true);
  }
  const elapsed = Math.max(0, nowMs - checkedMs);
  const recheckDue = elapsed > recheckMs;
  if (policy.state === "NO_SEAT") return result("NO_SEAT", recheckDue);
  if (policy.state === "EXPIRED" || nowMs >= expMs || elapsed > graceMs) {
    return result("EXPIRED", recheckDue);
  }
  // Offline past the recheck cadence is GRACE; a server-reported GRACE is never upgraded.
  const inGrace = recheckDue || policy.state === "GRACE";
  return result(inGrace ? "GRACE" : "ACTIVE", recheckDue);
}
