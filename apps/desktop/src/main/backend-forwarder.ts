import {
  BRIDGE_LIMITS,
  BackendRequestError,
  buildBackendRequest,
  effectiveDeadline,
  systemClock,
} from "@mach-bim/bridge-core";
import type { BridgeCommand, BridgeHandler, DeadlineClock, HandlerOutcome } from "@mach-bim/bridge-core";
import { validate } from "@mach-bim/contracts";
import { BRIDGE_REGISTRY } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { providerCredentialMessages } from "./messages.js";

export interface BackendFetchInit {
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
  redirect: "error";
  signal: AbortSignal;
}

export type BackendFetch = (url: string, init: BackendFetchInit) => Promise<Response>;

export interface BackendForwarderOptions {
  baseUrl: string;
  getAccessToken: () => string | undefined;
  fetch: BackendFetch;
  /** Dev only: permits an `http://127.0.0.1` base URL. */
  allowInsecureLoopback?: boolean;
  clock?: DeadlineClock;
  /** Rewrites a success body before result validation; returning undefined makes the frame a 500 INTERNAL. */
  transformSuccess?: (body: unknown) => unknown;
}

const MAX_ETAG_LENGTH = 1024;

const fail = (statusCode: number, code: string, message: string, retryable = false): HandlerOutcome => ({
  ok: false,
  statusCode,
  error: { code, message, retryable },
});

const internal = (retryable = false) => fail(500, "INTERNAL", "Internal error", retryable);
const deadline = () => fail(504, "DEADLINE_EXCEEDED", "Request deadline exceeded", true);
const tooLarge = () => fail(413, "IPC_LIMIT_EXCEEDED", "Frame exceeds the size limit");

export type ReadResult = { kind: "ok"; bytes: Uint8Array } | { kind: "too-large" };

/** Reads at most `maxFrameBytes`; cancels the stream as soon as the cap is crossed. */
export async function readCapped(response: Response): Promise<ReadResult> {
  const max = BRIDGE_LIMITS.maxFrameBytes;
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) {
    await response.body?.cancel().catch(() => undefined);
    return { kind: "too-large" };
  }
  if (response.body === null) return { kind: "ok", bytes: new Uint8Array(0) };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return { kind: "too-large" };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { kind: "ok", bytes };
}

function mapResponse(
  command: BridgeCommand,
  status: number,
  bytes: Uint8Array,
  etag: string | null,
  transformSuccess?: (body: unknown) => unknown,
): HandlerOutcome {
  let body: unknown;
  try {
    // A malformed body is a server defect, not a transient failure: never retryable.
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return internal();
  }
  const successStatus = BRIDGE_REGISTRY[command.method].successStatus;
  if (status === successStatus && (status === 200 || status === 201 || status === 202)) {
    if (transformSuccess) {
      body = transformSuccess(body);
      if (body === undefined) return internal();
    }
    // The result frame schema is method- and status-specific, so one check covers both.
    const frame = {
      bridgeVersion: 1,
      requestId: command.requestId,
      rendererSessionId: command.rendererSessionId,
      method: command.method,
      ok: true,
      statusCode: status,
      result: body,
    };
    if (!validate("desktop-result", frame).ok) return internal();
    const outcome: HandlerOutcome = { ok: true, statusCode: status, result: body };
    if (etag !== null && etag.length > 0 && etag.length <= MAX_ETAG_LENGTH) outcome.etag = etag;
    return outcome;
  }
  if (status >= 400 && status <= 599) {
    if (!validate("error", body).ok) return internal();
    const { code, message, correlationId, retryable, fieldErrors } = body as {
      code: string;
      message: string;
      correlationId: string;
      retryable: boolean;
      fieldErrors?: { path: string; code: string; message: string }[];
    };
    if (command.method === "shared.putProviderCredential") {
      // Free text from the backend could echo the key: keep only code, status, correlationId and retryable.
      return {
        ok: false,
        statusCode: status,
        error: { code, message: providerCredentialMessages.failed, correlationId, retryable },
      };
    }
    return {
      ok: false,
      statusCode: status,
      error: { code, message, correlationId, retryable, ...(fieldErrors !== undefined ? { fieldErrors } : {}) },
    };
  }
  return internal();
}

function idempotencyKeyOf(command: BridgeCommand): string | undefined {
  const header = command.payload["header"];
  if (typeof header !== "object" || header === null) return undefined;
  const key = (header as Record<string, unknown>)["Idempotency-Key"];
  return typeof key === "string" ? key : undefined;
}

/** Forwards `shared.*` commands to the backend and maps the HTTP response to a handler outcome. */
export function createBackendForwarder(opts: BackendForwarderOptions): BridgeHandler {
  const clock = opts.clock ?? systemClock;
  return async (command) => {
    const token = opts.getAccessToken();
    if (token === undefined || token === "") {
      return fail(403, "CAPABILITY_NOT_ENABLED", "Method is not enabled");
    }
    let request;
    try {
      const key = idempotencyKeyOf(command);
      request = buildBackendRequest(command, {
        baseUrl: opts.baseUrl,
        accessToken: token,
        ...(key !== undefined ? { idempotencyKey: key } : {}),
        ...(opts.allowInsecureLoopback !== undefined ? { allowInsecureLoopback: opts.allowInsecureLoopback } : {}),
      });
    } catch (error) {
      if (error instanceof BackendRequestError) {
        if (error.code === "INVALID_PAYLOAD") return fail(400, "VALIDATION_FAILED", "Command failed validation");
        if (error.code === "METHOD_NOT_ALLOWED") return fail(405, "METHOD_NOT_ALLOWED", "Method is not allowed");
      }
      return internal();
    }

    const controller = new AbortController();
    let timedOut = false;
    let onAbort: () => void = () => undefined;
    const aborted = new Promise<"aborted">((resolve) => {
      onAbort = () => resolve("aborted");
    });
    const handle = clock.setTimeout(
      () => {
        timedOut = true;
        controller.abort();
        onAbort();
      },
      effectiveDeadline(command.timeoutMs, BRIDGE_REGISTRY[command.method].mutation),
    );

    const work = (async (): Promise<HandlerOutcome> => {
      try {
        const response = await opts.fetch(request.url, {
          method: request.method,
          headers: request.headers,
          body: request.body,
          redirect: "error",
          signal: controller.signal,
        });
        const read = await readCapped(response);
        if (read.kind === "too-large") return tooLarge();
        return mapResponse(command, response.status, read.bytes, response.headers.get("etag"), opts.transformSuccess);
      } catch {
        // Error text can embed the URL or headers; never forward it.
        return timedOut ? deadline() : internal(true);
      }
    })();

    try {
      const winner = await Promise.race([work, aborted]);
      return winner === "aborted" ? deadline() : winner;
    } finally {
      clock.clearTimeout(handle);
    }
  };
}
