import { randomUUID } from "node:crypto";
import { BRIDGE_VERSION } from "./result-types.js";
import type { BridgeError, ErrorFrame, FieldError, SuccessFrame } from "./result-types.js";

export * from "./result-types.js";

export interface SuccessInput {
  requestId: string;
  rendererSessionId: string;
  method: string;
  statusCode: number;
  result: unknown;
  etag?: string;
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
  details?: Record<string, unknown>;
}

export function buildSuccess(input: SuccessInput): SuccessFrame {
  const frame: SuccessFrame = {
    bridgeVersion: BRIDGE_VERSION,
    requestId: input.requestId,
    rendererSessionId: input.rendererSessionId,
    method: input.method,
    ok: true,
    statusCode: input.statusCode,
    result: input.result,
  };
  if (input.etag !== undefined) frame.etag = input.etag;
  return frame;
}

export function buildError(input: ErrorInput): ErrorFrame {
  const error: BridgeError = {
    code: input.code,
    message: input.message,
    correlationId: input.correlationId ?? randomUUID(),
    retryable: input.retryable,
  };
  if (input.fieldErrors !== undefined) error.fieldErrors = input.fieldErrors;
  if (input.details !== undefined) error.details = input.details;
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
