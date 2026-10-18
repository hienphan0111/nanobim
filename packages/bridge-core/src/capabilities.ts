import { BRIDGE_REGISTRY } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import type { BridgeMethod } from "@mach-bim/contracts/src/generated/bridge-registry.js";

export const RELEASE_PHASES = ["P1", "P2", "P3", "P4", "P5"] as const;
export type ReleasePhase = (typeof RELEASE_PHASES)[number];
export type AuthState = "SIGNED_OUT" | "AUTHENTICATING" | "SIGNED_IN" | "EXPIRED";

export const MAX_ENABLED_METHODS = 256;

/** Methods usable before the user is signed in. */
export const SIGNED_OUT_METHODS: ReadonlySet<BridgeMethod> = new Set<BridgeMethod>([
  "desktop.bootstrap",
  "auth.signIn",
  // Must stay reachable while AUTHENTICATING (to cancel) and EXPIRED (to clear the session).
  "auth.signOut",
  "links.openExternal",
]);

export interface CapabilityPolicy {
  enabledPhases: Set<ReleasePhase>;
  /** Allowlist that can only narrow the phase-enabled set, never widen it. */
  enabledMethods?: Set<BridgeMethod>;
  disabledMethods?: Set<BridgeMethod>;
  authState: AuthState;
  requiredCapabilityFor?: (method: BridgeMethod) => string | null;
  userCapabilities: Set<string>;
}

export type MethodEnablement =
  | { ok: true }
  | { ok: false; code: "CAPABILITY_NOT_ENABLED"; statusCode: 403 };

const DENIED: MethodEnablement = { ok: false, code: "CAPABILITY_NOT_ENABLED", statusCode: 403 };

function isReleasePhase(phase: string): phase is ReleasePhase {
  return RELEASE_PHASES.some((p) => p === phase);
}

/**
 * A method is enabled only when all hold: its registry phase is enabled, it is in
 * `enabledMethods` (when given), it is not in `disabledMethods`, the auth-state rule
 * allows it, and the user has its required capability. The allowlist is not
 * authorization: backend and agent re-check.
 */
export function isMethodEnabled(method: BridgeMethod, policy: CapabilityPolicy): MethodEnablement {
  // Callers may pass an unchecked string from IPC; never resolve it through the prototype chain.
  if (!Object.hasOwn(BRIDGE_REGISTRY, method)) return DENIED;
  const { phase } = BRIDGE_REGISTRY[method];
  if (!isReleasePhase(phase) || !policy.enabledPhases.has(phase)) return DENIED;
  if (policy.enabledMethods && !policy.enabledMethods.has(method)) return DENIED;
  if (policy.disabledMethods?.has(method)) return DENIED;
  if (policy.authState !== "SIGNED_IN" && !SIGNED_OUT_METHODS.has(method)) return DENIED;
  const required = policy.requiredCapabilityFor?.(method) ?? null;
  if (required !== null && !policy.userCapabilities.has(required)) return DENIED;
  return { ok: true };
}

/** Sorted, unique methods enabled by the policy, for `desktop.bootstrap.enabledMethods`. */
export function computeEnabledMethods(policy: CapabilityPolicy): BridgeMethod[] {
  const methods = (Object.keys(BRIDGE_REGISTRY) as BridgeMethod[])
    .filter((m) => isMethodEnabled(m, policy).ok)
    .sort();
  return methods.slice(0, MAX_ENABLED_METHODS);
}
