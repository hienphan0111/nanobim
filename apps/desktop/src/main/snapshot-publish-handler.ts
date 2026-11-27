import {
  APP_IDEMPOTENCY_NAMESPACE,
  BackendRequestError,
  buildBackendRequest,
  deriveIdempotencyKey,
  effectiveDeadline,
  systemClock,
  validateCommandPayload,
} from "@mach-bim/bridge-core";
import type { AgentState, BridgeCommand, BridgeError, BridgeHandler, DeadlineClock, HandlerOutcome } from "@mach-bim/bridge-core";
import { validate } from "@mach-bim/contracts";
import type { LocalAgentChannel } from "./agent-link.js";
import type { BackendFetch } from "./backend-forwarder.js";
import { readCapped } from "./backend-forwarder.js";

/** Stops the backend calls before the bridge deadline. */
export const SNAPSHOT_PUBLISH_DEADLINE_MARGIN_MS = 2000;
export const MAX_SNAPSHOT_PAGES = 1000;
export const MAX_SNAPSHOT_ELEMENTS = 10_000;

export interface SnapshotPublishHandlerOptions {
  agentState: () => AgentState;
  channel: () => LocalAgentChannel | undefined;
  /** Signed-in user id; the idempotency keys are derived from it. */
  actorId: () => string | undefined;
  backend: {
    baseUrl: string;
    getAccessToken: () => string | undefined;
    /** Carries the user bearer. */
    fetch: BackendFetch;
    allowInsecureLoopback?: boolean;
  };
  clock?: DeadlineClock;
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
const stale = () => fail(409, "SNAPSHOT_STALE", "Snapshot is stale");
const invalid = () => fail(400, "VALIDATION_FAILED", "Command failed validation");

interface AgentPage {
  snapshotId: string;
  state: string;
  epochStart: number;
  epochEnd: number;
  scopeHash: string;
  nextCursor: string | null;
  elements: unknown[];
  coverage: unknown;
}

interface Payload {
  projectId: string;
  snapshotId: string;
  expectedContext: unknown;
  scope: { scopeHash: string };
  fields: string[];
}

type Step<T> = { ok: true; value: T } | { ok: false; outcome: HandlerOutcome };

/**
 * `desktop.publishSnapshot`: buffers every page of an agent snapshot (local.getSnapshotPage), checks
 * they are consistent, then creates, fills and seals the server model snapshot. Element data and
 * parameter values are never logged.
 */
export function createSnapshotPublishHandler(options: SnapshotPublishHandlerOptions): BridgeHandler {
  const clock = options.clock ?? systemClock;
  const log = options.log ?? (() => undefined);
  const running = new Set<AbortController>();
  options.subscribeAbort?.(() => {
    for (const controller of running) controller.abort();
  });

  const readPages = async (
    channel: LocalAgentChannel,
    payload: Payload,
    signal: AbortSignal,
  ): Promise<Step<{ pages: AgentPage[]; elementCount: number }>> => {
    const pages: AgentPage[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    let elementCount = 0;
    for (;;) {
      if (pages.length >= MAX_SNAPSHOT_PAGES) return { ok: false, outcome: invalid() };
      const outcome = await channel.request("local.getSnapshotPage", {
        path: { projectId: payload.projectId, snapshotId: payload.snapshotId },
        query: cursor === undefined ? {} : { cursor },
      });
      if (signal.aborted) return { ok: false, outcome: cancelled() };
      if (outcome.kind === "AGENT_ERROR") {
        log(`desktop.publishSnapshot agent ${outcome.code}`);
        if (outcome.code === "NOT_FOUND") return { ok: false, outcome: fail(404, "NOT_FOUND", "Snapshot not found") };
        if (outcome.code === "SNAPSHOT_STALE") return { ok: false, outcome: stale() };
        if (outcome.code === "DEADLINE_EXCEEDED") return { ok: false, outcome: deadline() };
        if (outcome.code === "LOCAL_HANDSHAKE_REQUIRED") return { ok: false, outcome: fail(409, outcome.code, "Local handshake is required") };
        if (outcome.code === "DEVICE_NOT_ENROLLED") return { ok: false, outcome: fail(409, outcome.code, "Device is not enrolled") };
        return { ok: false, outcome: unavailable(outcome.code === "BACKPRESSURE") };
      }
      if (outcome.kind === "PROTOCOL_VIOLATION") {
        log("desktop.publishSnapshot PROTOCOL_VIOLATION");
        return { ok: false, outcome: internal() };
      }
      if (outcome.kind !== "OK") {
        log(`desktop.publishSnapshot agent ${outcome.kind}`);
        return { ok: false, outcome: unavailable(true) };
      }
      if (!validate("snapshot-page", outcome.result).ok) return { ok: false, outcome: internal() };
      const page = outcome.result as AgentPage;
      const first = pages[0];
      if (page.state !== "COMPLETE" && page.state !== "PARTIAL") return { ok: false, outcome: stale() };
      if (
        page.snapshotId !== payload.snapshotId ||
        (first !== undefined &&
          (page.scopeHash !== first.scopeHash ||
            page.state !== first.state ||
            page.epochStart !== first.epochStart ||
            page.epochEnd !== first.epochEnd))
      ) {
        return { ok: false, outcome: stale() };
      }
      if (page.scopeHash !== payload.scope.scopeHash) return { ok: false, outcome: invalid() };
      elementCount += page.elements.length;
      if (elementCount > MAX_SNAPSHOT_ELEMENTS) return { ok: false, outcome: invalid() };
      pages.push(page);
      if (page.nextCursor === null) return { ok: true, value: { pages, elementCount } };
      if (seen.has(page.nextCursor)) return { ok: false, outcome: stale() };
      seen.add(page.nextCursor);
      cursor = page.nextCursor;
    }
  };

  /** One backend write; 4xx/5xx error bodies pass through unchanged. */
  const write = async (
    command: BridgeCommand,
    method: "shared.createModelSnapshot" | "shared.putModelSnapshotPage" | "shared.completeModelSnapshot",
    payload: Record<string, unknown>,
    key: string | undefined,
    token: string,
    signal: AbortSignal,
  ): Promise<Step<unknown>> => {
    const request = buildBackendRequest(
      { ...command, method, payload },
      {
        baseUrl: options.backend.baseUrl,
        accessToken: token,
        ...(key !== undefined ? { idempotencyKey: key } : {}),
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
    const read = await readCapped(response);
    if (read.kind === "too-large") return { ok: false, outcome: internal() };
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(read.bytes));
    } catch {
      return { ok: false, outcome: internal() };
    }
    const status = response.status;
    if (status === (method === "shared.createModelSnapshot" ? 201 : 200)) return { ok: true, value: body };
    if (status >= 400 && status <= 599 && validate("error", body).ok) {
      const error = body as BridgeError;
      log(`desktop.publishSnapshot backend ${status} ${error.code}`);
      return {
        ok: false,
        outcome: { ok: false, statusCode: status, error },
      };
    }
    return { ok: false, outcome: internal() };
  };

  const run = async (command: BridgeCommand, signal: AbortSignal, abortedOutcome: () => HandlerOutcome): Promise<HandlerOutcome> => {
    if (signal.aborted) return abortedOutcome();
    if (!validateCommandPayload(command).ok) return invalid();
    const token = options.backend.getAccessToken();
    const actorId = options.actorId();
    if (token === undefined || token === "" || actorId === undefined) return fail(403, "CAPABILITY_NOT_ENABLED", "Method is not enabled");
    const payload = command.payload as unknown as Payload;
    const channel = options.channel();
    if (options.agentState() !== "READY" || !channel) return unavailable(true);

    // Every page is read and checked before anything is created on the server.
    const read = await readPages(channel, payload, signal);
    if (signal.aborted) return abortedOutcome();
    if (!read.ok) return read.outcome;
    const { pages, elementCount } = read.value;
    const last = pages[pages.length - 1]!;
    const { projectId } = payload;

    const created = await write(
      command,
      "shared.createModelSnapshot",
      {
        path: { projectId },
        body: {
          context: payload.expectedContext,
          scope: payload.scope,
          fields: payload.fields,
          state: last.state,
          epochStart: last.epochStart,
          epochEnd: last.epochEnd,
          coverage: last.coverage,
          elementCount,
          pageCount: pages.length,
        },
      },
      deriveIdempotencyKey(APP_IDEMPOTENCY_NAMESPACE, actorId, `model-snapshot:${payload.snapshotId}`),
      token,
      signal,
    );
    if (signal.aborted) return abortedOutcome();
    if (!created.ok) return created.outcome;
    const serverSnapshotId = (created.value as { id?: unknown }).id;
    if (typeof serverSnapshotId !== "string") return internal();

    for (const [pageIndex, page] of pages.entries()) {
      const put = await write(
        command,
        "shared.putModelSnapshotPage",
        { path: { projectId, snapshotId: serverSnapshotId, pageIndex: String(pageIndex) }, body: { elements: page.elements } },
        undefined,
        token,
        signal,
      );
      if (signal.aborted) return abortedOutcome();
      if (!put.ok) return put.outcome;
    }

    const done = await write(
      command,
      "shared.completeModelSnapshot",
      { path: { projectId, snapshotId: serverSnapshotId } },
      deriveIdempotencyKey(APP_IDEMPOTENCY_NAMESPACE, actorId, `model-snapshot-complete:${serverSnapshotId}`),
      token,
      signal,
    );
    if (signal.aborted) return abortedOutcome();
    if (!done.ok) return done.outcome;
    log(`desktop.publishSnapshot OK pages=${pages.length} elements=${elementCount}`);
    return { ok: true, statusCode: 200, result: done.value };
  };

  return async (command) => {
    const controller = new AbortController();
    running.add(controller);
    let expired = false;
    const abortedOutcome = () => (expired ? deadline() : cancelled());
    let onAbort: () => void = () => undefined;
    const aborted = new Promise<HandlerOutcome>((resolve) => {
      onAbort = () => resolve(abortedOutcome());
      controller.signal.addEventListener("abort", onAbort, { once: true });
    });
    const timer = clock.setTimeout(() => {
      expired = true;
      controller.abort();
    }, Math.max(0, effectiveDeadline(command.timeoutMs, false) - SNAPSHOT_PUBLISH_DEADLINE_MARGIN_MS));
    try {
      // Agent reads cannot be aborted. Settle promptly; the signal checks prevent late replies
      // from starting another page read or backend write.
      return await Promise.race([run(command, controller.signal, abortedOutcome), aborted]);
    } catch (error) {
      if (controller.signal.aborted) return abortedOutcome();
      if (error instanceof BackendRequestError && error.code === "INVALID_PAYLOAD") return invalid();
      // Error text can embed headers or element data; never forward or log it.
      log("desktop.publishSnapshot failed");
      return internal();
    } finally {
      clock.clearTimeout(timer);
      controller.signal.removeEventListener("abort", onAbort);
      running.delete(controller);
    }
  };
}
