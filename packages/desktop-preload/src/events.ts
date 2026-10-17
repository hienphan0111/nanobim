import { preloadMessages } from "./messages.js";
import { EventSequencer } from "@mach-bim/bridge-core";
import type { DesktopEvent, EventEnvelope } from "@mach-bim/bridge-core";
import { validate } from "@mach-bim/contracts/browser";

export const EVENT_CHANNEL = "mach-bim:event";
export const EVENT_CANCEL_CHANNEL = "mach-bim:event-cancel";
const BRIDGE_VERSION = 1;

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
  subscribe(subscriptionId: string, handler: EventHandler, options?: SubscribeOptions): Unsubscribe;
  /** Resume a subscription after a gap; the next accepted sequence is `nextSequence`. */
  resync(subscriptionId: string, nextSequence: number): void;
  disposeAll(): void;
}

interface Entry {
  handler: EventHandler;
  options: SubscribeOptions;
}

export function createEventApi(transport: EventTransport, opts: EventApiOptions): EventApi {
  const { rendererSessionId } = opts;
  const sequencer = new EventSequencer(rendererSessionId);
  const subscriptions = new Map<string, Set<Entry>>();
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
    if (!entries || entries.size === 0) return;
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

  const api: EventApi = {
    subscribe(subscriptionId, handler, options = {}) {
      if (disposed) throw new Error(preloadMessages.eventApiDisposed);
      const entry: Entry = { handler, options: { ...options } };
      let entries = subscriptions.get(subscriptionId);
      if (!entries) {
        entries = new Set();
        subscriptions.set(subscriptionId, entries);
      }
      entries.add(entry);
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
      sequencer.dispose();
    },
  };
  return Object.freeze(api);
}
