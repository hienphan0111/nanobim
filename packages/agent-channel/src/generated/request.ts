/* GENERATED from docs/prd/contracts/schemas/agent-channel-request.json by scripts/generate-types.mjs. Do not edit. */

/**
 * Pipe-level request frame from desktop to local agent (not an HTTP operation). The client owns requestId. The handshake is the first request, method "channel.hello", whose payload is agent-channel-hello.json. Method names are local.<operationId> for local-openapi.yaml operations (not served yet) and agent.<name> for agent-internal methods. Before a successful hello, any other method, a second hello or a malformed first frame gets an error reply when a requestId is readable, and the agent then closes the connection.
 */
export interface AgentChannelRequest {
  requestId: number;
  method: string;
  payload: unknown;
}
