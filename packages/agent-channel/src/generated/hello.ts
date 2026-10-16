/* GENERATED from docs/prd/contracts/schemas/agent-channel-hello.json by scripts/generate-types.mjs. Do not edit. */

export interface AgentChannelHello {
  channelVersion: 1;
  clientInstanceId: string;
  clientBuildHash: string;
  expectedAgentBuildHash: string;
  clientProcessId: number;
  nonce: string;
  /**
   * @maxItems 64
   */
  requestedCapabilities: string[];
}
