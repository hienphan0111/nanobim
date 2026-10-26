/* GENERATED from docs/prd/contracts/schemas/agent-device-credential-set.json by scripts/generate-types.mjs. Do not edit. */

/**
 * Payload of the pipe-only method agent.setDeviceCredential (desktop main to agent, never renderer-callable). The newest set replaces the older one; the agent keeps it in memory only. The reply result is the empty object, validated by agent-device-credential-clear.json.
 */
export interface AgentDeviceCredentialSet {
  deviceId: string;
  /**
   * Opaque device credential. Never logged or persisted by the agent, and never part of a reply or an exception message. Examples carry a placeholder only.
   */
  token: string;
  /**
   * Copied from the backend credentialMetadata.expiresAt; the agent does not compute a TTL.
   */
  expiresAt: string;
}
