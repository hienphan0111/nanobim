/* GENERATED from docs/prd/contracts/schemas/agent-channel-reply.json by scripts/generate-types.mjs. Do not edit. */

/**
 * Pipe-level reply frame from local agent to desktop (not an HTTP operation); requestId echoes the request. The success result of channel.hello is agent-channel-hello-ack.json. Agent error codes: CHANNEL_HELLO_REQUIRED (non-hello method or second hello before/after handshake), HELLO_INVALID (hello payload fails the schema), INVALID_REQUEST (frame is an object but not a valid request), METHOD_NOT_FOUND, BACKPRESSURE (> 32 in flight), DEADLINE_EXCEEDED, DUPLICATE_REQUEST_ID (id already in flight on this connection), AGENT_BUILD_HASH_MISMATCH, PEER_MISMATCH, LOCAL_HANDSHAKE_REQUIRED (local.localContext before a stored local.localHandshake for the project), DEVICE_NOT_ENROLLED (no device credential set), INTERNAL. retryable is true only for BACKPRESSURE and DEADLINE_EXCEEDED.
 */
export type AgentChannelReply =
  | {
      requestId: number;
      ok: true;
      result: unknown;
    }
  | {
      requestId: number;
      ok: false;
      error: Error;
    };

export interface Error {
  code: string;
  message: string;
  correlationId: string;
  retryable: boolean;
  fieldErrors?: {
    path: string;
    code: string;
    message: string;
  }[];
  details?: {};
}
