import { validate } from "@mach-bim/contracts";
import { computeEnabledMethods } from "./capabilities.js";
import type { AuthState, CapabilityPolicy } from "./capabilities.js";

export type AgentState = "STARTING" | "READY" | "OFFLINE" | "INCOMPATIBLE";

export interface DesktopBootstrap {
  bridgeVersion: 1;
  specVersion: "2.2";
  rendererSessionId: string;
  authState: AuthState;
  userId: string | null;
  agentState: AgentState;
  enabledMethods: string[];
}

export interface BuildBootstrapInput {
  rendererSessionId: string;
  policy: CapabilityPolicy;
  userId: string | null;
  agentState: AgentState;
}

/**
 * Builds the `desktop.bootstrap` payload from explicit fields only (never spreads input),
 * so nothing outside the schema, such as tokens, can leak to the renderer.
 * A `userId` passed while the auth state is not SIGNED_IN or EXPIRED is coerced to null.
 * Throws if the result does not validate against the contract.
 */
export function buildBootstrap(input: BuildBootstrapInput): DesktopBootstrap {
  const { authState } = input.policy;
  const bootstrap: DesktopBootstrap = {
    bridgeVersion: 1,
    specVersion: "2.2",
    rendererSessionId: input.rendererSessionId,
    authState,
    userId: authState === "SIGNED_IN" || authState === "EXPIRED" ? input.userId : null,
    agentState: input.agentState,
    enabledMethods: computeEnabledMethods(input.policy),
  };
  const result = validate("desktop-bootstrap", bootstrap);
  if (!result.ok) {
    throw new Error(`Invalid desktop.bootstrap: ${result.errors.map((e) => `${e.path} ${e.message}`).join("; ")}`);
  }
  return bootstrap;
}
