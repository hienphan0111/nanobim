import { randomUUID } from "node:crypto";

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
}

export interface SuccessFrame extends FrameBase {
  ok: true;
  statusCode: number;
  result: unknown;
}

export interface ErrorFrame extends FrameBase {
  ok: false;
  statusCode: number;
  error: BridgeError;
}

export type ResultFrame = SuccessFrame | ErrorFrame;

export interface SuccessInput {
  requestId: string;
  rendererSessionId: string;
  method: string;
  statusCode: number;
  result: unknown;
}

export interface ErrorInput {
  requestId: string;
  rendererSessionId: string;
  method: string;
  statusCode: number;
  code: string;
  message: string;
  retryable: boolean;
  fieldErrors?: FieldError[];
  correlationId?: string;
}

export function buildSuccess(input: SuccessInput): SuccessFrame {
  return {
    bridgeVersion: BRIDGE_VERSION,
    requestId: input.requestId,
    rendererSessionId: input.rendererSessionId,
    method: input.method,
    ok: true,
    statusCode: input.statusCode,
    result: input.result,
  };
}

export function buildError(input: ErrorInput): ErrorFrame {
  const error: BridgeError = {
    code: input.code,
    message: input.message,
    correlationId: input.correlationId ?? randomUUID(),
    retryable: input.retryable,
  };
  if (input.fieldErrors !== undefined) error.fieldErrors = input.fieldErrors;
  return {
    bridgeVersion: BRIDGE_VERSION,
    requestId: input.requestId,
    rendererSessionId: input.rendererSessionId,
    method: input.method,
    ok: false,
    statusCode: input.statusCode,
    error,
  };
}

const CREDENTIAL_HEADERS = new Set(["authorization", "proxy-authorization", "cookie", "set-cookie"]);

export function stripCredentialHeaders<T>(headers: Record<string, T>): Record<string, T> {
  const kept: Record<string, T> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (CREDENTIAL_HEADERS.has(lower) || lower.includes("token")) continue;
    kept[name] = value;
  }
  return kept;
}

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
