/* GENERATED from docs/prd/contracts/schemas/agent-channel-reply.json by scripts/generate-types.mjs. Do not edit. */

/**
 * Pipe-level reply frame from local agent to desktop (not an HTTP operation); requestId echoes the request. The success result of channel.hello is agent-channel-hello-ack.json. Agent error codes: CHANNEL_HELLO_REQUIRED (non-hello method or second hello before/after handshake), HELLO_INVALID (hello payload fails the schema), INVALID_REQUEST (frame is an object but not a valid request), METHOD_NOT_FOUND, BACKPRESSURE (> 32 in flight), DEADLINE_EXCEEDED, DUPLICATE_REQUEST_ID (id already in flight on this connection), AGENT_BUILD_HASH_MISMATCH, PEER_MISMATCH, LOCAL_HANDSHAKE_REQUIRED (local.localContext before a stored local.localHandshake for the project), DEVICE_NOT_ENROLLED (no device credential set), INTERNAL. Snapshot methods (local.startSnapshot, local.getSnapshotPage) add SNAPSHOT_STALE (the document epoch differs from expectedContext.epoch at start or from the snapshot's epochStart when paging; no data is returned), CONTEXT_MISMATCH (expectedContext does not match a current context apart from epoch, or a SELECTED_ELEMENTS or ACTIVE_VIEW request targets a document other than the session's active document), REVIT_BUSY (the session already has queued or running work; retryable) and SCOPE_UNSUPPORTED (scope kind or includeLinks not supported yet), and reuse NOT_FOUND, CURSOR_INVALID, IDEMPOTENCY_CONFLICT, INVALID_REQUEST, LOCAL_HANDSHAKE_REQUIRED and DEVICE_NOT_ENROLLED. The capture methods (local.captureViewpoint, agent.readViewpointImage) reuse SNAPSHOT_STALE (the epoch differs from expectedContext.epoch, or changed during the capture; no image is kept), CONTEXT_MISMATCH (no matching context, the document is not active, or viewUniqueId is not the active view), REVIT_BUSY, SCOPE_UNSUPPORTED, DEADLINE_EXCEEDED, NOT_FOUND, IDEMPOTENCY_CONFLICT, INVALID_REQUEST, LOCAL_HANDSHAKE_REQUIRED and DEVICE_NOT_ENROLLED, and add CAPTURE_FAILED (the add-in could not export the view: not capturable, export error or too large; not retryable). The focus method (local.focusViewpoint) reuses SNAPSHOT_STALE (expectedContext.epoch is not the current epoch, or the epoch changed during the focus), CONTEXT_MISMATCH (no matching context, the viewpoint belongs to another binding or document, or the document is not the active document of its Revit session), NOT_FOUND (unknown or expired viewpoint), SCOPE_UNSUPPORTED (reconciliationToken is given; reconciliation is not supported yet), REVIT_BUSY, DEADLINE_EXCEEDED, IDEMPOTENCY_CONFLICT, INVALID_REQUEST, LOCAL_HANDSHAKE_REQUIRED and DEVICE_NOT_ENROLLED, and adds FOCUS_FAILED (the add-in could not open the target: the view was deleted, is not openable, or the applied view differs from the target; not retryable). agent.focusTarget reuses the local.focusViewpoint codes, except NOT_FOUND, which it never returns because the target is given; it also returns SCOPE_UNSUPPORTED when the target has sheetUniqueId or viewportUniqueId. retryable is true only for BACKPRESSURE, DEADLINE_EXCEEDED and REVIT_BUSY.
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
