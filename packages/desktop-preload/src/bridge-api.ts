import { BRIDGE_REGISTRY } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { BRIDGE_VERSION, ResponseGate } from "@mach-bim/bridge-core/browser";
import type { ErrorFrame, ResultFrame, SuccessFrame } from "@mach-bim/bridge-core/browser";
import { validate } from "@mach-bim/contracts/browser";
import { preloadMessages } from "./messages.js";
import type {
  BridgeCommandPayload,
  BridgeMethod,
  BridgeResult,
} from "@mach-bim/contracts/src/generated/bridge-registry.js";

export const BRIDGE_CHANNEL = "mach-bim:bridge";
export const DEFAULT_TIMEOUT_MS = 30000;
/** Extra wait beyond the envelope timeout so main's own deadline error frame wins the race. */
const TIMEOUT_GRACE_MS = 5000;
const FORBIDDEN_HEADERS: ReadonlySet<string> = new Set(["idempotency-key", "authorization"]);

export type BridgeRequestErrorCode = "SESSION_MISMATCH" | "INVALID_RESULT_FRAME" | "REQUEST_TIMEOUT";

/** Rejection for a response that never reaches the caller (stale session, malformed frame, no answer). */
export class BridgeRequestError extends Error {
  constructor(
    readonly code: BridgeRequestErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "BridgeRequestError";
  }
}

export interface BridgeTransport {
  invoke(channel: string, envelope: unknown): Promise<unknown>;
}

export interface BridgeApiOptions {
  rendererSessionId: string;
  randomUUID?: () => string;
}

export interface BridgeCallOptions {
  intentId?: string;
  timeoutMs?: number;
}

type ForbiddenHeader = "Idempotency-Key" | "Authorization";

/** Registry payload minus the headers that only the main process may set. */
export type RendererPayload<P> = P extends { header: infer H }
  ? keyof Omit<H, ForbiddenHeader> extends never
    ? Omit<P, "header"> & { header?: Record<string, never> }
    : Omit<P, "header"> & { header: Omit<H, ForbiddenHeader> }
  : P;

type MethodsOf<G extends string> = Extract<BridgeMethod, `${G}.${string}`>;
type GroupOf<M extends string> = M extends `${infer G}.${string}` ? G : never;
type NameOf<M extends string, G extends string> = M extends `${G}.${infer N}` ? N : never;

/** Preserve the wire envelope so callers can distinguish success from failure. */
export type BridgeResponse<M extends BridgeMethod> =
  | (Omit<SuccessFrame, "method" | "result"> & { method: M; result: BridgeResult<M> })
  | ErrorFrame;

export type BridgeApi = {
  readonly [G in GroupOf<BridgeMethod>]: {
    readonly [M in MethodsOf<G> as NameOf<M, G>]: (
      payload: RendererPayload<BridgeCommandPayload<M>>,
      options?: BridgeCallOptions,
    ) => Promise<BridgeResponse<M>>;
  };
};

function stripForbiddenHeaders(payload: unknown): unknown {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return payload;
  const copy: Record<string, unknown> = { ...payload };
  const header = copy["header"];
  if (typeof header === "object" && header !== null && !Array.isArray(header)) {
    copy["header"] = Object.fromEntries(
      Object.entries(header).filter(([key]) => !FORBIDDEN_HEADERS.has(key.toLowerCase())),
    );
  }
  return copy;
}

/** Resolves with the transport answer once it passes the contract, session and correlation checks. */
async function settle(
  gate: ResponseGate,
  requestId: string,
  method: string,
  timeoutMs: number,
  pending: Promise<unknown>,
): Promise<ResultFrame> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new BridgeRequestError("REQUEST_TIMEOUT", preloadMessages.requestTimeout)),
      timeoutMs + TIMEOUT_GRACE_MS,
    );
  });
  try {
    const raw = await Promise.race([pending, timeout]);
    if (!validate("desktop-result", raw).ok) {
      throw new BridgeRequestError("INVALID_RESULT_FRAME", preloadMessages.invalidResultFrame);
    }
    const frame = raw as ResultFrame;
    if (frame.requestId !== requestId || frame.method !== method) {
      throw new BridgeRequestError("INVALID_RESULT_FRAME", preloadMessages.invalidResultFrame);
    }
    const decision = gate.accept(frame);
    if (!decision.deliver) {
      throw decision.reason === "stale-session"
        ? new BridgeRequestError("SESSION_MISMATCH", preloadMessages.sessionMismatch)
        : new BridgeRequestError("INVALID_RESULT_FRAME", preloadMessages.invalidResultFrame);
    }
    return decision.result;
  } finally {
    clearTimeout(timer);
    gate.cancel(requestId);
  }
}

export function createBridgeApi(
  transport: BridgeTransport,
  opts: BridgeApiOptions,
  gate: ResponseGate = new ResponseGate(opts.rendererSessionId),
): BridgeApi {
  const { rendererSessionId } = opts;
  const randomUUID = opts.randomUUID ?? (() => globalThis.crypto.randomUUID());

  const groups: Record<string, Record<string, unknown>> = {};
  for (const [method, entry] of Object.entries(BRIDGE_REGISTRY)) {
    const dot = method.indexOf(".");
    const group = method.slice(0, dot);
    const name = method.slice(dot + 1);
    const call = async (payload: unknown, options: BridgeCallOptions = {}): Promise<unknown> => {
      if (entry.mutation && !options.intentId) {
        throw new Error(preloadMessages.intentIdRequired);
      }
      const requestId = randomUUID();
      const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const envelope = {
        bridgeVersion: BRIDGE_VERSION,
        requestId,
        ...(entry.mutation ? { intentId: options.intentId } : {}),
        rendererSessionId,
        method,
        timeoutMs,
        payload: stripForbiddenHeaders(payload),
      };
      gate.expect(requestId);
      return settle(gate, requestId, method, timeoutMs, Promise.resolve().then(() => transport.invoke(BRIDGE_CHANNEL, envelope)));
    };
    (groups[group] ??= {})[name] = call;
  }
  for (const group of Object.values(groups)) Object.freeze(group);
  // The group/name layout is derived from the same registry keys that define BridgeApi.
  return Object.freeze(groups) as unknown as BridgeApi;
}
