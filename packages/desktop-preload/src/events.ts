import { preloadMessages } from "./messages.js";
import { BRIDGE_VERSION, EventSequencer } from "@mach-bim/bridge-core/browser";
import type { DesktopEvent, EventEnvelope } from "@mach-bim/bridge-core/browser";
import type { BridgeCommandPayload } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import type { BridgeApi } from "./bridge-api.js";
import { validate } from "@mach-bim/contracts/browser";

export const EVENT_CHANNEL = "mach-bim:event";
export const EVENT_CANCEL_CHANNEL = "mach-bim:event-cancel";
/** Frames for not-yet-known subscription ids held while `shared.getEvents` is in flight. */
export const EVENT_BUFFER_LIMIT = 256;

/**
 * Raw event delivery. `on` receives only the frame (never the ipcRenderer event) and returns
 * nothing; `off` must remove exactly the listener that was passed to `on`.
 */
export interface EventTransport {
  on(channel: string, listener: (frame: unknown) => void): void;
  off(channel: string, listener: (frame: unknown) => void): void;
  invoke(channel: string, envelope: unknown): Promise<unknown>;
}

/** `rendererSessionId` is supplied by main/bootstrap; it is deliberately not a subscribe argument. */
export interface EventApiOptions {
  rendererSessionId: string;
  /** Called when the startup buffer drops its oldest frame. */
  onDiagnostic?: (diagnostic: EventDiagnostic) => void;
}

export interface EventDiagnostic {
  code: "BUFFER_OVERFLOW";
  dropped: number;
}

/** The `shared.getEvents` payload; main answers with the `subscriptionId` that events carry. */
export type EventFilter = Parameters<BridgeApi["shared"]["getEvents"]>[0];

/** The slice of the bridge API that subscribing needs. */
export interface EventBridge {
  shared: Pick<BridgeApi["shared"], "getEvents">;
}

export interface GapInfo {
  subscriptionId: string;
  expected: number;
  received: number;
}

export interface SubscribeOptions {
  /** Only deliver events whose `event.type` matches. */
  type?: string;
  /** Called when a sequence gap is detected; the subscription stays paused until `resync`. */
  onGap?: (gap: GapInfo) => void;
}

export type Unsubscribe = () => void;
export type EventHandler = (event: EventEnvelope) => void;

export interface EventApi {
  /** Asks main for a subscription via `shared.getEvents`; the id comes from the response. */
  subscribe(filter: EventFilter, handler: EventHandler, options?: SubscribeOptions): Promise<Unsubscribe>;
  /** Resume a subscription after a gap; the next accepted sequence is `nextSequence`. */
  resync(subscriptionId: string, nextSequence: number): void;
  disposeAll(): void;
}

interface Entry {
  handler: EventHandler;
  options: SubscribeOptions;
}

export function createEventApi(
  transport: EventTransport,
  opts: EventApiOptions,
  bridge: EventBridge,
): EventApi {
  const { rendererSessionId } = opts;
  const sequencer = new EventSequencer(rendererSessionId);
  const subscriptions = new Map<string, Set<Entry>>();
  /** Frames that arrived for an unknown id while at least one subscribe call is unresolved. */
  const startupBuffer: DesktopEvent[] = [];
  const unresolved = new Set<symbol>();
  let disposed = false;

  const cancel = (subscriptionId: string): void => {
    transport
      .invoke(EVENT_CANCEL_CHANNEL, { bridgeVersion: BRIDGE_VERSION, rendererSessionId, subscriptionId })
      .catch(() => undefined);
  };

  const onFrame = (raw: unknown): void => {
    if (disposed) return;
    if (!validate("desktop-event", raw).ok) return;
    const frame = raw as DesktopEvent;
    if (frame.rendererSessionId !== rendererSessionId) return;
    const entries = subscriptions.get(frame.subscriptionId);
    if (!entries || entries.size === 0) {
      if (unresolved.size > 0) buffer(frame);
      return;
    }
    route(frame, entries);
  };

  const buffer = (frame: DesktopEvent): void => {
    startupBuffer.push(frame);
    if (startupBuffer.length <= EVENT_BUFFER_LIMIT) return;
    startupBuffer.shift();
    try {
      opts.onDiagnostic?.({ code: "BUFFER_OVERFLOW", dropped: 1 });
    } catch {
      // Diagnostics must not break delivery.
    }
  };

  const route = (frame: DesktopEvent, entries: Set<Entry>): void => {
    const decision = sequencer.accept(frame);
    if (decision.kind === "gap") {
      for (const entry of [...entries]) {
        if (disposed) return;
        if (!entries.has(entry)) continue;
        try {
          entry.options.onGap?.({
            subscriptionId: frame.subscriptionId,
            expected: decision.expected,
            received: decision.received,
          });
        } catch {
          // Another subscriber may still be able to initiate resync.
        }
      }
      return;
    }
    if (decision.kind !== "deliver") return;
    for (const entry of [...entries]) {
      if (disposed) return;
      if (entry.options.type !== undefined && entry.options.type !== frame.event.type) continue;
      if (!entries.has(entry)) continue;
      try {
        entry.handler(structuredClone(frame.event));
      } catch {
        // A throwing handler must not starve the others.
      }
    }
  };

  transport.on(EVENT_CHANNEL, onFrame);

  const settleStartup = (token: symbol): void => {
    unresolved.delete(token);
    if (unresolved.size === 0) startupBuffer.length = 0;
  };

  const replay = (subscriptionId: string): void => {
    const mine = startupBuffer.filter((f) => f.subscriptionId === subscriptionId);
    for (let k = startupBuffer.length - 1; k >= 0; k--) {
      if (startupBuffer[k]!.subscriptionId === subscriptionId) startupBuffer.splice(k, 1);
    }
    for (const frame of mine) {
      if (disposed) return;
      const entries = subscriptions.get(subscriptionId);
      if (!entries || entries.size === 0) return;
      route(frame, entries);
    }
  };

  const api: EventApi = {
    async subscribe(filter, handler, options = {}) {
      if (disposed) throw new Error(preloadMessages.eventApiDisposed);
      const token = Symbol("subscribe");
      unresolved.add(token);
      let subscriptionId: string;
      try {
        // The transport listener is already attached, so early frames are buffered, not lost.
        const response = await bridge.shared.getEvents(filter);
        if (!response.ok) throw new Error(preloadMessages.subscribeFailed);
        subscriptionId = response.result.subscriptionId;
        if (typeof subscriptionId !== "string") throw new Error(preloadMessages.subscribeFailed);
        if (disposed) {
          cancel(subscriptionId);
          throw new Error(preloadMessages.eventApiDisposed);
        }
      } catch (error) {
        settleStartup(token);
        throw error;
      }
      const entry: Entry = { handler, options: { ...options } };
      let entries = subscriptions.get(subscriptionId);
      if (!entries) {
        entries = new Set();
        subscriptions.set(subscriptionId, entries);
      }
      entries.add(entry);
      replay(subscriptionId);
      settleStartup(token);
      return () => {
        const current = subscriptions.get(subscriptionId);
        if (disposed || !current?.delete(entry)) return;
        if (current.size === 0) {
          subscriptions.delete(subscriptionId);
          cancel(subscriptionId);
        }
      };
    },
    resync(subscriptionId, nextSequence) {
      if (disposed) return;
      sequencer.resync(subscriptionId, nextSequence);
    },
    disposeAll() {
      if (disposed) return;
      disposed = true;
      transport.off(EVENT_CHANNEL, onFrame);
      for (const subscriptionId of subscriptions.keys()) cancel(subscriptionId);
      subscriptions.clear();
      startupBuffer.length = 0;
      unresolved.clear();
      sequencer.dispose();
    },
  };
  return Object.freeze(api);
}
