/* GENERATED from docs/prd/contracts/schemas/agent-channel-hello-ack.json by scripts/generate-types.mjs. Do not edit. */

/**
 * Pipe-level reply to agent-channel-hello (not an HTTP operation). The client MUST verify that nonce echoes the hello nonce and that agentBuildHash equals expectedAgentBuildHash before sending requests. signature is reserved (base64 Ed25519 over `nonce|agentBuildHash`) and optional until agent-side key distribution is decided (DEC2-19/DEC2-20). Notification frames pushed by the agent have the shape { kind: "notification", type, payload } with no requestId; see $defs.notificationFrame.
 */
export interface AgentChannelHelloAck {
  bridgeVersion: 1;
  nonce: string;
  agentBuildHash: string;
  /**
   * @maxItems 64
   */
  capabilities: string[];
  acceptedAt: string;
  signature?: string;
}
