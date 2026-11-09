import { randomUUID } from "node:crypto";
import { BackendRequestError, buildBackendRequest, effectiveDeadline, systemClock, validateCommandPayload } from "@mach-bim/bridge-core";
import type { AgentState, BridgeCommand, BridgeHandler, DeadlineClock, HandlerOutcome } from "@mach-bim/bridge-core";
import { validate } from "@mach-bim/contracts";
import { FOCUS_DEADLINE_MS } from "./agent-link.js";
import type { LocalAgentChannel } from "./agent-link.js";
import type { BackendFetch } from "./backend-forwarder.js";
import { readSmallJson } from "./export-handler.js";

/** Answers this long before the bridge deadline so the renderer never sees a 504. */
export const SERVER_FOCUS_DEADLINE_MARGIN_MS = 2000;

export interface ServerFocusHandlerOptions {
  agentState: () => AgentState;
  channel: () => LocalAgentChannel | undefined;
  backend: {
    baseUrl: string;
    getAccessToken: () => string | undefined;
    /** Carries the user bearer. */
    fetch: BackendFetch;
    allowInsecureLoopback?: boolean;
  };
  clock?: DeadlineClock;
  /** Fresh idempotency key per agent call. */
  newKey?: () => string;
  /** Registers an abort callback (sign-out, quit); returns its unsubscribe. */
  subscribeAbort?: (abort: () => void) => () => void;
  log?: (line: string) => void;
}

const fail = (statusCode: number, code: string, message: string, retryable = false): HandlerOutcome => ({
  ok: false,
  statusCode,
  error: { code, message, retryable },
});

const deadline = () => fail(504, "DEADLINE_EXCEEDED", "Request deadline exceeded", true);
const cancelled = () => fail(499, "CANCELLED", "Request was cancelled");
const unavailable = (retryable: boolean) => fail(503, "AGENT_UNAVAILABLE", "Local agent is unavailable", retryable);
const internal = () => fail(500, "INTERNAL", "Internal error", true);

interface ViewpointTarget {
  context: { bindingId: string };
  sheetUniqueId?: unknown;
  viewportUniqueId?: unknown;
}

/**
 * `desktop.focusServerViewpoint`: reads the SERVER viewpoint with shared.getViewpoint and sends its
 * target to the local agent with agent.focusTarget. The target is never logged or returned.
 */
export function createServerFocusHandler(options: ServerFocusHandlerOptions): BridgeHandler {
  const clock = options.clock ?? systemClock;
  const log = options.log ?? (() => undefined);
  const newKey = options.newKey ?? randomUUID;
  const running = new Set<AbortController>();
  options.subscribeAbort?.(() => {
    for (const controller of running) controller.abort();
  });

  const getViewpoint = async (
    command: BridgeCommand,
    projectId: string,
    viewpointId: string,
    token: string,
    signal: AbortSignal,
  ): Promise<{ ok: true; body: unknown } | { ok: false; outcome: HandlerOutcome }> => {
    const request = buildBackendRequest(
      { ...command, method: "shared.getViewpoint", payload: { path: { projectId, viewpointId } } },
      {
        baseUrl: options.backend.baseUrl,
        accessToken: token,
        ...(options.backend.allowInsecureLoopback !== undefined ? { allowInsecureLoopback: options.backend.allowInsecureLoopback } : {}),
      },
    );
    const response = await options.backend.fetch(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      redirect: "error",
      signal,
    });
    if (response.status === 200) return { ok: true, body: await readSmallJson(response) };
    const body = await readSmallJson(response).catch(() => undefined);
    const status = response.status;
    if (status === 404) return { ok: false, outcome: fail(404, "NOT_FOUND", "Viewpoint not found") };
    if (status >= 400 && status <= 599 && validate("error", body).ok) {
      const { code, message, correlationId, retryable } = body as { code: string; message: string; correlationId: string; retryable: boolean };
      return { ok: false, outcome: { ok: false, statusCode: status, error: { code, message, correlationId, retryable } } };
    }
    if (status === 401 || status === 403) return { ok: false, outcome: fail(status, "FORBIDDEN", "Request was denied") };
    return { ok: false, outcome: fail(502, "INVALID_RESPONSE", "Backend request failed", status >= 500) };
  };

  const run = async (command: BridgeCommand, signal: AbortSignal, abortedOutcome: () => HandlerOutcome): Promise<HandlerOutcome> => {
    if (!validateCommandPayload(command).ok) return fail(400, "INVALID_REQUEST", "Request failed validation");
    const token = options.backend.getAccessToken();
    if (token === undefined || token === "") return fail(403, "CAPABILITY_NOT_ENABLED", "Method is not enabled");
    const { projectId, viewpointId, expectedContext } = command.payload as {
      projectId: string;
      viewpointId: string;
      expectedContext: { bindingId: string };
    };

    const read = await getViewpoint(command, projectId, viewpointId, token, signal);
    if (!read.ok) return read.outcome;
    if (!validate("viewpoint", read.body).ok) return fail(502, "INVALID_RESPONSE", "Backend response is invalid");
    const target = (read.body as { target?: ViewpointTarget }).target;
    if (target === undefined || target.sheetUniqueId !== undefined || target.viewportUniqueId !== undefined) {
      return fail(422, "SCOPE_UNSUPPORTED", "Viewpoint cannot be focused in Revit");
    }
    if (target.context.bindingId !== expectedContext.bindingId) {
      return fail(409, "CONTEXT_MISMATCH", "Viewpoint belongs to another model binding");
    }

    const channel = options.channel();
    if (options.agentState() !== "READY" || !channel) return unavailable(true);
    if (signal.aborted) return abortedOutcome();

    const aborted = new Promise<"ABORTED">((resolve) => signal.addEventListener("abort", () => resolve("ABORTED"), { once: true }));
    const agentDeadline = new Promise<"DEADLINE">((resolve) => {
      const handle = clock.setTimeout(() => {
        resolve("DEADLINE");
      }, FOCUS_DEADLINE_MS);
      void aborted.then(() => clock.clearTimeout(handle));
    });
    const request = channel.request("agent.focusTarget", { projectId, idempotencyKey: newKey(), expectedContext, target });
    const outcome = await Promise.race([request, aborted, agentDeadline]);
    if (outcome === "ABORTED" || signal.aborted) return abortedOutcome();
    if (outcome === "DEADLINE") {
      log("desktop.focusServerViewpoint DEADLINE_EXCEEDED");
      return deadline();
    }
    switch (outcome.kind) {
      case "OK":
        // The link validated the reply against focus-result; re-check so an invalid reply is never a success.
        if (!validate("focus-result", outcome.result).ok) return internal();
        return { ok: true, statusCode: 200, result: outcome.result };
      case "AGENT_ERROR": {
        log(`desktop.focusServerViewpoint ${outcome.code}`);
        if (outcome.code === "DEADLINE_EXCEEDED") return deadline();
        if (outcome.code === "BACKPRESSURE") return unavailable(true);
        return fail(409, outcome.code, "Revit could not focus the viewpoint", outcome.code === "REVIT_BUSY");
      }
      case "PROTOCOL_VIOLATION":
        log("desktop.focusServerViewpoint PROTOCOL_VIOLATION");
        return internal();
      default:
        log(`desktop.focusServerViewpoint ${outcome.kind}`);
        return unavailable(true);
    }
  };

  return async (command) => {
    const controller = new AbortController();
    running.add(controller);
    let expired = false;
    const timer = clock.setTimeout(() => {
      expired = true;
      controller.abort();
    }, Math.max(0, effectiveDeadline(command.timeoutMs, false) - SERVER_FOCUS_DEADLINE_MARGIN_MS));
    const abortedOutcome = () => (expired ? deadline() : cancelled());
    try {
      return await run(command, controller.signal, abortedOutcome);
    } catch (error) {
      if (controller.signal.aborted) return abortedOutcome();
      if (error instanceof BackendRequestError && error.code === "INVALID_PAYLOAD") {
        return fail(400, "INVALID_REQUEST", "Request failed validation");
      }
      // Error text can embed headers or the target; never forward or log it.
      log("desktop.focusServerViewpoint failed");
      return internal();
    } finally {
      clock.clearTimeout(timer);
      running.delete(controller);
    }
  };
}
