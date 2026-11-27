/* GENERATED from docs/prd/contracts/schemas/agent-channel-request.json by scripts/generate-types.mjs. Do not edit. */

/**
 * Pipe-level request frame from desktop to local agent (not an HTTP operation). The client owns requestId. The handshake is the first request, method "channel.hello", whose payload is agent-channel-hello.json. Method names are local.<operationId> for local-openapi.yaml operations (not served yet) and agent.<name> for agent-internal methods (agent.ping, agent.setDeviceCredential with payload agent-device-credential-set.json, agent.clearDeviceCredential with payload agent-device-credential-clear.json, agent.setProjectBindings with payload agent-project-bindings.json; agent.readViewpointImage with payload agent-viewpoint-image-read.json and result agent-viewpoint-image-chunk.json, pipe-only main to agent, at most 512 KiB per chunk; agent.focusTarget with payload agent-focus-target.json and result focus-result.json, pipe-only main to agent; the two credential methods are pipe-only and reply with result {}) and adapter.<name> for methods sent by the Revit add-in on the add-in pipe (adapter.documents with payload addin-channel-documents.json, adapter.takeWork with payload {} and result addin-channel-work.json, adapter.snapshotChunk with payload addin-channel-snapshot-chunk.json and result {continue: boolean}, adapter.captureResult with payload addin-channel-capture-result.json and result {}, adapter.focusResult with payload addin-channel-focus-result.json and result {}). Before a successful hello, any other method, a second hello or a malformed first frame gets an error reply when a requestId is readable, and the agent then closes the connection.
 */
export interface AgentChannelRequest {
  requestId: number;
  method: string;
  payload: unknown;
}
