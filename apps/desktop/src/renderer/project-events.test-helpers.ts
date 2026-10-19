import { vi } from "vitest";
import type { EventApi, EventHandler, GapInfo, SubscribeOptions } from "@mach-bim/desktop-preload";

interface Sub {
  handler: EventHandler;
  options: SubscribeOptions;
}

/** Fake `EventApi`: records subscriptions and lets tests push events or gaps into the latest one. */
export function fakeEvents() {
  const subs: Sub[] = [];
  const unsubscribes: ReturnType<typeof vi.fn>[] = [];
  const subscribe = vi.fn(async (_filter: unknown, handler: EventHandler, options: SubscribeOptions = {}) => {
    subs.push({ handler, options });
    const unsubscribe = vi.fn();
    unsubscribes.push(unsubscribe);
    return unsubscribe;
  });
  return {
    subscribe,
    resync: vi.fn(),
    disposeAll: vi.fn(),
    unsubscribes,
    emit: (event: Record<string, unknown> & { eventId: string }, index = subs.length - 1) =>
      subs[index]!.handler(event),
    gap: (info: GapInfo = { subscriptionId: "s", expected: 1, received: 3 }, index = subs.length - 1) =>
      subs[index]!.options.onGap?.(info),
  } satisfies EventApi & Record<string, unknown>;
}
