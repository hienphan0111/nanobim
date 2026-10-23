// Browser-safe: no node:* imports.
export const BRIDGE_VERSION = 1;

export interface FieldError {
  path: string;
  code: string;
  message: string;
}

interface FrameBase {
  bridgeVersion: typeof BRIDGE_VERSION;
  requestId: string;
  rendererSessionId: string;
  method: string;
}

export interface BridgeError {
  code: string;
  message: string;
  correlationId: string;
  retryable: boolean;
  fieldErrors?: FieldError[];
  details?: Record<string, unknown>;
}

export interface SuccessFrame extends FrameBase {
  ok: true;
  statusCode: number;
  result: unknown;
  /** Opaque ETag response header of a shared call, echoed byte for byte into If-Match. */
  etag?: string;
}

export interface ErrorFrame extends FrameBase {
  ok: false;
  statusCode: number;
  error: BridgeError;
}

export type ResultFrame = SuccessFrame | ErrorFrame;

export type GateDecision =
  | { deliver: true; result: ResultFrame }
  | { deliver: false; reason: "stale-session" | "unknown-request" };

/** Preload-side gate: only the first result of a pending request in the current session is delivered. */
export class ResponseGate {
  private readonly pending = new Set<string>();

  constructor(private sessionId: string) {}

  expect(requestId: string): void {
    this.pending.add(requestId);
  }

  /** Forget a request that settled without an accepted result (timeout, transport failure, rejected frame). */
  cancel(requestId: string): void {
    this.pending.delete(requestId);
  }

  has(requestId: string): boolean {
    return this.pending.has(requestId);
  }

  accept(result: ResultFrame): GateDecision {
    if (result.rendererSessionId !== this.sessionId) return { deliver: false, reason: "stale-session" };
    if (!this.pending.delete(result.requestId)) return { deliver: false, reason: "unknown-request" };
    return { deliver: true, result };
  }

  reset(newSessionId: string): void {
    this.sessionId = newSessionId;
    this.pending.clear();
  }
}
