import { validate } from "@mach-bim/contracts";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { computeEnabledMethods } from "./capabilities.js";
import type { CapabilityPolicy } from "./capabilities.js";

export type DesktopBootstrap = BridgeResult<"desktop.bootstrap">;
export type AgentState = DesktopBootstrap["agentState"];

export interface BuildBootstrapInput {
  rendererSessionId: string;
  policy: CapabilityPolicy;
  userId: string | null;
  agentState: AgentState;
  settingsScopeIds?: { user: string; tenant: string };
  /** Agent build hash verified by main in the hello ack. Only emitted when agentState is READY. */
  agentBuildHash?: string | null;
}

const BUILD_HASH = /^[a-f0-9]{64}$/;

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
    // Coerced to null (never thrown) unless the agent is READY and the hash is well formed.
    agentBuildHash:
      input.agentState === "READY" && typeof input.agentBuildHash === "string" && BUILD_HASH.test(input.agentBuildHash)
        ? input.agentBuildHash
        : null,
    enabledMethods: computeEnabledMethods(input.policy),
  };
  // Copied field by field and only while signed in, so no other key or state can carry ids out.
  if (authState === "SIGNED_IN" && input.settingsScopeIds) {
    bootstrap.settingsScopeIds = { user: input.settingsScopeIds.user, tenant: input.settingsScopeIds.tenant };
  }
  const result = validate("desktop-bootstrap", bootstrap);
  if (!result.ok) {
    throw new Error(`Invalid desktop.bootstrap: ${result.errors.map((e) => `${e.path} ${e.message}`).join("; ")}`);
  }
  return bootstrap;
}
