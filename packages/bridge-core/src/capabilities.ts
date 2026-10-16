import { BRIDGE_REGISTRY } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import type { BridgeMethod } from "@mach-bim/contracts/src/generated/bridge-registry.js";

export type ReleasePhase = "P1" | "P2" | "P3" | "P4" | "P5";
export type AuthState = "SIGNED_OUT" | "AUTHENTICATING" | "SIGNED_IN" | "EXPIRED";

export const MAX_ENABLED_METHODS = 256;

/** Methods usable before the user is signed in. */
export const SIGNED_OUT_METHODS: ReadonlySet<BridgeMethod> = new Set<BridgeMethod>([
  "desktop.bootstrap",
  "auth.signIn",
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

/**
 * A method is enabled only when all hold: its registry phase is enabled, it is in
 * `enabledMethods` (when given), it is not in `disabledMethods`, the auth-state rule
 * allows it, and the user has its required capability. The allowlist is not
 * authorization: backend and agent re-check.
 */
export function isMethodEnabled(method: BridgeMethod, policy: CapabilityPolicy): MethodEnablement {
  const entry = BRIDGE_REGISTRY[method];
  if (!entry) return DENIED;
  if (!(policy.enabledPhases as Set<string>).has(entry.phase)) return DENIED;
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
