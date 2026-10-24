import { BRIDGE_REGISTRY } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import type { BridgeMethod } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { isMethodEnabled } from "./capabilities.js";
import type { CapabilityPolicy } from "./capabilities.js";
import { validateCommandFrame, validateCommandPayload } from "./envelope.js";
import type { BridgeCommand, FrameContext, FrameReject } from "./envelope.js";
import { APP_IDEMPOTENCY_NAMESPACE, deriveIdempotencyKey, resolveIntent } from "./idempotency.js";
import type { IntentStore } from "./idempotency.js";
import { DeadlineExceededError, effectiveDeadline, withDeadline } from "./limits.js";
import type { DeadlineClock, InFlightTracker } from "./limits.js";
import { buildError, buildSuccess } from "./result.js";
import type { ErrorFrame, FieldError, ResultFrame } from "./result.js";

export type DesktopResult = ResultFrame;

export interface HandlerError {
  code: string;
  message: string;
  retryable?: boolean;
  fieldErrors?: FieldError[];
  /** Server-issued correlation id, passed through unchanged; generated when absent. */
  correlationId?: string;
  /** Structured, renderer-safe context (e.g. `backendCode`). */
  details?: Record<string, unknown>;
}

export type HandlerOutcome =
  | { ok: true; statusCode: 200 | 201 | 202; result: unknown; etag?: string }
  | { ok: false; statusCode: number; error: HandlerError };

export type BridgeHandler = (command: BridgeCommand) => Promise<HandlerOutcome>;

/** Thrown by a handler to produce an error frame that keeps its code, retryable and fieldErrors. */
export class BridgeHandlerError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly retryable: boolean;
  readonly fieldErrors: FieldError[] | undefined;
  readonly correlationId: string | undefined;

  constructor(statusCode: number, error: HandlerError) {
    super(error.message);
    this.name = "BridgeHandlerError";
    this.statusCode = statusCode;
    this.code = error.code;
    this.retryable = error.retryable ?? false;
    this.fieldErrors = error.fieldErrors;
    this.correlationId = error.correlationId;
  }
}

export interface DispatcherOptions {
  /** A function is evaluated on every dispatch, so the policy can follow auth state. */
  policy: CapabilityPolicy | (() => CapabilityPolicy);
  intentStore: IntentStore;
  inFlight: InFlightTracker;
  clock: DeadlineClock;
  /** A function is evaluated once per dispatch; `undefined` rejects mutations. */
  actorId: string | (() => string | undefined);
  namespace?: string;
  handlers: Partial<Record<BridgeMethod, BridgeHandler>>;
  /**
   * Replaces the payload that is hashed into the persisted intent record. The handler
   * still receives the original payload. A throwing hook fails the request closed with
   * a fixed INTERNAL error before any intent is claimed.
   */
  intentHashInput?: (method: BridgeMethod, payload: unknown) => unknown;
}

export interface Dispatcher {
  /** Resolves to `null` only when the frame must be dropped without any reply. */
  dispatch(raw: string | Uint8Array, ctx: FrameContext): Promise<DesktopResult | null>;
}

// Used when a frame was rejected before a requestId could be read.
const NIL_UUID = "00000000-0000-0000-0000-000000000000";

const REJECT_MESSAGES: Record<FrameReject["code"], string> = {
  IPC_LIMIT_EXCEEDED: "Frame exceeds the size limit",
  IPC_SENDER_REJECTED: "Sender is not allowed",
  IPC_SESSION_MISMATCH: "Renderer session does not match",
  METHOD_NOT_ALLOWED: "Method is not allowed",
  VALIDATION_FAILED: "Command failed validation",
};

export function createDispatcher(options: DispatcherOptions): Dispatcher {
  const { policy: policyOption, intentStore, inFlight, clock, actorId: actorOption, namespace, handlers, intentHashInput } = options;

  async function dispatch(raw: string | Uint8Array, ctx: FrameContext): Promise<DesktopResult | null> {
    const verdict = validateCommandFrame(raw, ctx);
    if (verdict.kind === "drop") return null;
    if (verdict.kind === "reject") {
      return buildError({
        requestId: verdict.requestId ?? NIL_UUID,
        // Never echo a renderer-supplied session id that failed the check.
        rendererSessionId: ctx.expectedSessionId,
        method: verdict.method,
        statusCode: verdict.statusCode,
        code: verdict.code,
        message: REJECT_MESSAGES[verdict.code],
        retryable: false,
      });
    }

    const { command } = verdict;
    const fail = (
      statusCode: number,
      code: string,
      message: string,
      retryable = false,
      fieldErrors?: FieldError[],
      correlationId?: string,
      details?: Record<string, unknown>,
    ): ErrorFrame =>
      buildError({
        requestId: command.requestId,
        rendererSessionId: command.rendererSessionId,
        method: command.method,
        statusCode,
        code,
        message,
        retryable,
        ...(fieldErrors ? { fieldErrors } : {}),
        ...(correlationId !== undefined ? { correlationId } : {}),
        ...(details !== undefined ? { details } : {}),
      });

    const enabled = isMethodEnabled(command.method, typeof policyOption === "function" ? policyOption() : policyOption);
    if (!enabled.ok) return fail(enabled.statusCode, enabled.code, "Method is not enabled");
    const handler = handlers[command.method];
    if (!handler) return fail(403, "CAPABILITY_NOT_ENABLED", "Method is not enabled");

    const isMutation = BRIDGE_REGISTRY[command.method].mutation;
    if (isMutation && command.intentId === undefined) {
      return fail(400, "VALIDATION_FAILED", "Command failed validation", false, [
        { path: "/intentId", code: "required", message: "intentId is required for mutations" },
      ]);
    }

    // Resolved once, so a sign-out mid-request cannot change the key derived for it.
    const actorId = typeof actorOption === "function" ? actorOption() : actorOption;
    if (isMutation && actorId === undefined) return fail(403, "CAPABILITY_NOT_ENABLED", "Method is not enabled");

    // Take the slot before any store write so overflow leaves no trace.
    const slot = inFlight.tryAcquire(command.rendererSessionId, command.requestId);
    if (!slot.ok) {
      return slot.code === "IPC_LIMIT_EXCEEDED"
        ? fail(slot.statusCode, slot.code, "Too many requests", true)
        : fail(slot.statusCode, slot.code, "Request is already in flight");
    }
    try {
      const intentId = isMutation ? command.intentId : undefined;
      // The key is a pure function of actor + intent, so the payload can be validated
      // before the intent is persisted; an invalid command never claims an intent.
      let ready =
        intentId === undefined || actorId === undefined
          ? command
          : withKey(command, deriveIdempotencyKey(namespace ?? APP_IDEMPOTENCY_NAMESPACE, actorId, intentId));
      const checked = validateCommandPayload(ready);
      if (!checked.ok) return fail(400, "VALIDATION_FAILED", "Command failed validation", false, checked.errors);
      if (intentId !== undefined && actorId !== undefined) {
        let hashInput: unknown = command.payload;
        if (intentHashInput) {
          try {
            hashInput = intentHashInput(command.method, command.payload);
          } catch {
            // Neither the payload nor the exception message may reach the reply.
            return fail(500, "INTERNAL", "Internal error");
          }
        }
        const intent = await resolveIntent(intentStore, {
          actorId,
          intentId,
          method: command.method,
          payload: hashInput,
          ...(namespace !== undefined ? { namespace } : {}),
        });
        if (!intent.ok) return fail(intent.statusCode, intent.code, "Intent conflicts with an earlier request");
        ready = withKey(command, intent.idempotencyKey);
      }

      const deadlineMs = effectiveDeadline(ready.timeoutMs, isMutation);
      const outcome = await withDeadline(
        (async () => handler(ready))(),
        deadlineMs,
        clock,
      );
      if (!outcome.ok) {
        const { error } = outcome;
        return fail(
          outcome.statusCode,
          error.code,
          error.message,
          error.retryable ?? false,
          error.fieldErrors,
          error.correlationId,
          error.details,
        );
      }
      return buildSuccess({
        requestId: command.requestId,
        rendererSessionId: command.rendererSessionId,
        method: command.method,
        statusCode: outcome.statusCode,
        result: outcome.result,
        ...(outcome.etag !== undefined ? { etag: outcome.etag } : {}),
      });
    } catch (error) {
      if (error instanceof DeadlineExceededError) {
        return fail(504, "DEADLINE_EXCEEDED", "Request deadline exceeded", true);
      }
      if (error instanceof BridgeHandlerError) {
        return fail(error.statusCode, error.code, error.message, error.retryable, error.fieldErrors, error.correlationId);
      }
      return fail(500, "INTERNAL", "Internal error");
    } finally {
      slot.release();
    }
  }

  return { dispatch };
}

function withKey(command: BridgeCommand, key: string): BridgeCommand {
  const header = command.payload.header;
  return {
    ...command,
    payload: {
      ...command.payload,
      header: { ...(typeof header === "object" && header !== null ? header : {}), "Idempotency-Key": key },
    },
  };
}
