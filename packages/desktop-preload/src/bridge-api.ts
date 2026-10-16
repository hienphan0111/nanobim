import { BRIDGE_REGISTRY } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import type { ErrorFrame, SuccessFrame } from "@mach-bim/bridge-core";
import { preloadMessages } from "./messages.js";
import type {
  BridgeCommandPayload,
  BridgeMethod,
  BridgeResult,
} from "@mach-bim/contracts/src/generated/bridge-registry.js";

export const BRIDGE_CHANNEL = "mach-bim:bridge";
export const DEFAULT_TIMEOUT_MS = 30000;
const BRIDGE_VERSION = 1;
const FORBIDDEN_HEADERS: ReadonlySet<string> = new Set(["idempotency-key", "authorization"]);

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

export function createBridgeApi(transport: BridgeTransport, opts: BridgeApiOptions): BridgeApi {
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
      const envelope = {
        bridgeVersion: BRIDGE_VERSION,
        requestId: randomUUID(),
        ...(entry.mutation ? { intentId: options.intentId } : {}),
        rendererSessionId,
        method,
        timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        payload: stripForbiddenHeaders(payload),
      };
      return transport.invoke(BRIDGE_CHANNEL, envelope);
    };
    (groups[group] ??= {})[name] = call;
  }
  for (const group of Object.values(groups)) Object.freeze(group);
  // The group/name layout is derived from the same registry keys that define BridgeApi.
  return Object.freeze(groups) as unknown as BridgeApi;
}
