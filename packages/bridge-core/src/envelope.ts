import { validate } from "@mach-bim/contracts";
import type { ValidationResult } from "@mach-bim/contracts";
import { isBridgeMethod } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import type { BridgeMethod } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { BRIDGE_LIMITS } from "./limits.js";
import { BRIDGE_VERSION } from "./result.js";

export const APP_ORIGIN = "app://mach-bim";
export const INVALID_METHOD = "__invalid__";
export const MIN_TIMEOUT_MS = 100;

export interface SenderInfo {
  webContentsId: number;
  frameId: number;
  isMainFrame: boolean;
  origin: string;
}

export interface FrameContext {
  expectedSessionId: string;
  sender: SenderInfo;
  boundWebContentsId: number;
  boundFrameId: number;
}

export interface BridgeCommand {
  bridgeVersion: typeof BRIDGE_VERSION;
  requestId: string;
  intentId?: string;
  rendererSessionId: string;
  method: BridgeMethod;
  timeoutMs: number;
  payload: Record<string, unknown>;
}

export type RejectCode =
  | "IPC_LIMIT_EXCEEDED"
  | "IPC_SENDER_REJECTED"
  | "IPC_SESSION_MISMATCH"
  | "METHOD_NOT_ALLOWED"
  | "VALIDATION_FAILED";

/** `requestId` is null only when the frame was rejected before it could be parsed. */
export interface FrameReject {
  kind: "reject";
  requestId: string | null;
  method: BridgeMethod | typeof INVALID_METHOD;
  statusCode: number;
  code: RejectCode;
}

export type FrameDrop = { kind: "drop"; reason: string };
export type FrameAccept = { kind: "accept"; command: BridgeCommand };
export type FrameVerdict = FrameAccept | FrameReject | FrameDrop;

const STATUS: Record<RejectCode, number> = {
  IPC_LIMIT_EXCEEDED: 413,
  IPC_SENDER_REJECTED: 403,
  IPC_SESSION_MISMATCH: 403,
  METHOD_NOT_ALLOWED: 405,
  VALIDATION_FAILED: 400,
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ENVELOPE_KEYS: ReadonlySet<string> = new Set([
  "bridgeVersion",
  "requestId",
  "intentId",
  "rendererSessionId",
  "method",
  "timeoutMs",
  "payload",
]);
const FORBIDDEN_HEADERS = ["authorization", "idempotency-key"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

function reject(
  code: RejectCode,
  requestId: string | null,
  method: FrameReject["method"],
): FrameReject {
  return { kind: "reject", requestId, method, statusCode: STATUS[code], code };
}

function parseFrame(raw: string | Uint8Array): unknown {
  try {
    const text = typeof raw === "string" ? raw : new TextDecoder("utf-8", { fatal: true }).decode(raw);
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** True when the sender is exactly the bound main frame of the app origin. */
function isBoundSender(sender: SenderInfo, ctx: FrameContext): boolean {
  return (
    sender.isMainFrame &&
    sender.origin === APP_ORIGIN &&
    sender.webContentsId === ctx.boundWebContentsId &&
    sender.frameId === ctx.boundFrameId
  );
}

function hasForbiddenHeader(header: Record<string, unknown>): boolean {
  return Object.keys(header).some((k) => FORBIDDEN_HEADERS.includes(k.toLowerCase()));
}

/**
 * Checks a raw renderer frame before dispatch. The envelope is validated as received;
 * nothing is stripped or coerced. A caller-supplied method string is never echoed.
 */
export function validateCommandFrame(raw: string | Uint8Array, ctx: FrameContext): FrameVerdict {
  const size = typeof raw === "string" ? Buffer.byteLength(raw, "utf8") : raw.byteLength;
  if (size > BRIDGE_LIMITS.maxFrameBytes) return reject("IPC_LIMIT_EXCEEDED", null, INVALID_METHOD);

  // An unbound sender gets no reply at all, so nothing from its frame is parsed or echoed.
  if (!isBoundSender(ctx.sender, ctx)) return { kind: "drop", reason: "sender is not the bound frame" };

  const frame = parseFrame(raw);
  if (!isRecord(frame)) return { kind: "drop", reason: "frame is not a JSON object" };
  if (frame.bridgeVersion !== BRIDGE_VERSION) return { kind: "drop", reason: "unsupported bridgeVersion" };
  const requestId = frame.requestId;
  if (!isUuid(requestId)) return { kind: "drop", reason: "missing or invalid requestId" };

  const method = isBridgeMethod(frame.method) ? frame.method : INVALID_METHOD;

  if (frame.rendererSessionId !== ctx.expectedSessionId) {
    return reject("IPC_SESSION_MISMATCH", requestId, method);
  }
  if (!isBridgeMethod(frame.method)) return reject("METHOD_NOT_ALLOWED", requestId, INVALID_METHOD);

  const { rendererSessionId, intentId, timeoutMs, payload } = frame;
  const wellFormed =
    Object.keys(frame).every((k) => ENVELOPE_KEYS.has(k)) &&
    typeof rendererSessionId === "string" &&
    (intentId === undefined || isUuid(intentId)) &&
    isRecord(payload) &&
    (payload.header === undefined || isRecord(payload.header));
  if (!wellFormed || !isRecord(payload)) return reject("VALIDATION_FAILED", requestId, method);

  if (isRecord(payload.header) && hasForbiddenHeader(payload.header)) {
    return reject("VALIDATION_FAILED", requestId, method);
  }

  if (
    typeof timeoutMs !== "number" ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < MIN_TIMEOUT_MS ||
    timeoutMs > BRIDGE_LIMITS.maxTimeoutMs
  ) {
    return reject("VALIDATION_FAILED", requestId, method);
  }

  const command: BridgeCommand = {
    bridgeVersion: BRIDGE_VERSION,
    requestId,
    rendererSessionId,
    method: frame.method,
    timeoutMs,
    payload,
  };
  if (typeof intentId === "string") command.intentId = intentId;
  return { kind: "accept", command };
}

/** Full contract-schema validation; run after main has filled the Idempotency-Key. */
export function validateCommandPayload(command: BridgeCommand): ValidationResult {
  return validate("desktop-command", command);
}
