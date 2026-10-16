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

export type BridgeHandler = (command: BridgeCommand) => Promise<{ statusCode: number; result: unknown }>;

export interface DispatcherOptions {
  policy: CapabilityPolicy;
  intentStore: IntentStore;
  inFlight: InFlightTracker;
  clock: DeadlineClock;
  actorId: string;
  namespace?: string;
  handlers: Partial<Record<BridgeMethod, BridgeHandler>>;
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
  const { policy, intentStore, inFlight, clock, actorId, namespace, handlers } = options;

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
      });

    const enabled = isMethodEnabled(command.method, policy);
    if (!enabled.ok) return fail(enabled.statusCode, enabled.code, "Method is not enabled");
    const handler = handlers[command.method];
    if (!handler) return fail(403, "CAPABILITY_NOT_ENABLED", "Method is not enabled");

    const isMutation = BRIDGE_REGISTRY[command.method].mutation;
    if (isMutation && command.intentId === undefined) {
      return fail(400, "VALIDATION_FAILED", "Command failed validation", false, [
        { path: "/intentId", code: "required", message: "intentId is required for mutations" },
      ]);
    }

    // Take the slot before any store write so overflow leaves no trace.
    const slot = inFlight.tryAcquire(command.rendererSessionId, command.requestId);
    if (!slot.ok) {
      return fail(slot.statusCode, slot.code, "Too many requests", slot.statusCode === 429);
    }
    try {
      let ready = command;
      if (isMutation && command.intentId !== undefined) {
        // The key is a pure function of actor + intent, so the payload can be validated
        // before the intent is persisted; an invalid command never claims an intent.
        const key = deriveIdempotencyKey(namespace ?? APP_IDEMPOTENCY_NAMESPACE, actorId, command.intentId);
        ready = withKey(command, key);
        const checked = validateCommandPayload(ready);
        if (!checked.ok) return fail(400, "VALIDATION_FAILED", "Command failed validation", false, checked.errors);
        const intent = await resolveIntent(intentStore, {
          actorId,
          intentId: command.intentId,
          method: command.method,
          payload: command.payload,
          ...(namespace !== undefined ? { namespace } : {}),
        });
        if (!intent.ok) return fail(intent.statusCode, intent.code, "Intent conflicts with an earlier request");
        ready = withKey(command, intent.idempotencyKey);
      } else {
        const checked = validateCommandPayload(ready);
        if (!checked.ok) return fail(400, "VALIDATION_FAILED", "Command failed validation", false, checked.errors);
      }

      const deadlineMs = effectiveDeadline(ready.timeoutMs, isMutation);
      const outcome = await withDeadline(
        (async () => handler(ready))(),
        deadlineMs,
        clock,
      );
      return buildSuccess({
        requestId: command.requestId,
        rendererSessionId: command.rendererSessionId,
        method: command.method,
        statusCode: outcome.statusCode,
        result: outcome.result,
      });
    } catch (error) {
      if (error instanceof DeadlineExceededError) {
        return fail(504, "DEADLINE_EXCEEDED", "Request deadline exceeded", true);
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
