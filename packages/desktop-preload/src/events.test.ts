import { describe, expect, it, vi } from "vitest";
import { EVENT_CANCEL_CHANNEL, EVENT_CHANNEL, createEventApi } from "./index.js";

const SESSION = "11111111-1111-4111-8111-111111111111";
const OLD_SESSION = "22222222-2222-4222-8222-222222222222";
const SUB_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SUB_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const UUID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

function eventId(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

function frame(n: number, over: Record<string, unknown> = {}, type = "job.progressed") {
  return {
    bridgeVersion: 1,
    rendererSessionId: SESSION,
    subscriptionId: SUB_A,
    sequence: n,
    event: {
      eventId: eventId(n),
      type,
      schemaVersion: "2.1",
      aggregateId: UUID,
      aggregateRevision: 1,
      projectId: UUID,
      occurredAt: "2026-10-17T00:00:00Z",
      correlationId: UUID,
      causationId: null,
      payload: {},
    },
    ...over,
  };
}

function setup() {
  const listeners = new Set<(frame: unknown) => void>();
  const invoke = vi.fn(async (_c: string, _e: unknown) => ({}));
  const transport = {
    on: (_c: string, l: (frame: unknown) => void) => void listeners.add(l),
    off: (_c: string, l: (frame: unknown) => void) => void listeners.delete(l),
    invoke,
  };
  const api = createEventApi(transport, { rendererSessionId: SESSION });
  const emit = (f: unknown) => [...listeners].forEach((l) => l(f));
  return { api, emit, listeners, invoke };
}

describe("createEventApi", () => {
  it("delivers only the parsed event to the handler", () => {
    const { api, emit } = setup();
    const handler = vi.fn();
    api.subscribe(SUB_A, handler);
    emit(frame(1));
    expect(handler).toHaveBeenCalledOnce();
    expect(handler.mock.calls[0]).toHaveLength(1);
    const arg = handler.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(arg["eventId"]).toBe(eventId(1));
    expect("sender" in arg).toBe(false);
    expect("rendererSessionId" in arg).toBe(false);
  });

  it("drops frames from another session", () => {
    const { api, emit } = setup();
    const handler = vi.fn();
    api.subscribe(SUB_A, handler);
    emit(frame(1, { rendererSessionId: OLD_SESSION }));
    expect(handler).not.toHaveBeenCalled();
  });

  it("drops invalid frames and unknown subscriptions", () => {
    const { api, emit } = setup();
    const handler = vi.fn();
    api.subscribe(SUB_A, handler);
    emit(frame(1, { bridgeVersion: 2 }));
    emit(frame(1, { extra: true }));
    emit("junk");
    emit(frame(1, { subscriptionId: SUB_B }));
    expect(handler).not.toHaveBeenCalled();
    emit(frame(1));
    expect(handler).toHaveBeenCalledOnce();
  });

  it("filters by event type", () => {
    const { api, emit } = setup();
    const handler = vi.fn();
    api.subscribe(SUB_A, handler, { type: "job.completed" });
    emit(frame(1));
    emit(frame(2, {}, "job.completed"));
    expect(handler).toHaveBeenCalledOnce();
  });

  it("delivers a duplicate eventId once", () => {
    const { api, emit } = setup();
    const handler = vi.fn();
    api.subscribe(SUB_A, handler);
    emit(frame(1));
    emit(frame(1));
    expect(handler).toHaveBeenCalledOnce();
  });

  it("reports a sequence gap and resumes after resync", () => {
    const { api, emit } = setup();
    const handler = vi.fn();
    const onGap = vi.fn();
    api.subscribe(SUB_A, handler, { onGap });
    emit(frame(1));
    emit(frame(3));
    expect(onGap).toHaveBeenCalledWith({ subscriptionId: SUB_A, expected: 2, received: 3 });
    expect(handler).toHaveBeenCalledOnce();
    api.resync(SUB_A, 4);
    emit(frame(4));
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("keeps other handlers when one unsubscribes and cancels only after the last", () => {
    const { api, emit, invoke } = setup();
    const a = vi.fn();
    const b = vi.fn();
    const offA = api.subscribe(SUB_A, a);
    const offB = api.subscribe(SUB_A, b);
    offA();
    emit(frame(1));
    expect(a).not.toHaveBeenCalled();
    expect(b).toHaveBeenCalledOnce();
    expect(invoke).not.toHaveBeenCalled();
    offB();
    expect(invoke).toHaveBeenCalledWith(EVENT_CANCEL_CHANNEL, {
      bridgeVersion: 1,
      rendererSessionId: SESSION,
      subscriptionId: SUB_A,
    });
  });

  it("disposeAll removes the transport listener, cancels every subscription and blocks subscribe", () => {
    const { api, emit, listeners, invoke } = setup();
    const a = vi.fn();
    const b = vi.fn();
    api.subscribe(SUB_A, a);
    api.subscribe(SUB_B, b);
    expect(listeners.size).toBe(1);
    const listener = [...listeners][0]!;
    api.disposeAll();
    expect(listeners.size).toBe(0);
    listener(frame(1));
    emit(frame(1, { subscriptionId: SUB_B }));
    expect(a).not.toHaveBeenCalled();
    expect(b).not.toHaveBeenCalled();
    const cancelled = invoke.mock.calls
      .filter(([channel]) => channel === EVENT_CANCEL_CHANNEL)
      .map(([, env]) => (env as { subscriptionId: string }).subscriptionId);
    expect(cancelled.sort()).toEqual([SUB_A, SUB_B]);
    expect(() => api.subscribe(SUB_A, a)).toThrow();
  });

  it("registers on the event channel and has no session parameter", () => {
    const on = vi.fn();
    const api = createEventApi(
      { on, off: vi.fn(), invoke: vi.fn(async () => ({})) },
      { rendererSessionId: SESSION },
    );
    expect(on).toHaveBeenCalledWith(EVENT_CHANNEL, expect.any(Function));
    expect(api.subscribe.length).toBeLessThanOrEqual(3);
    expect(Object.isFrozen(api)).toBe(true);
  });

  it.each(["event", "gap"])("stops pending %s callbacks when a callback disposes the API", (kind) => {
    const { api, emit, listeners, invoke } = setup();
    const dispose = vi.fn(() => api.disposeAll());
    const remaining = vi.fn();
    api.subscribe(SUB_A, kind === "event" ? dispose : vi.fn(), { onGap: dispose });
    api.subscribe(SUB_A, kind === "event" ? remaining : vi.fn(), { onGap: remaining });

    emit(frame(kind === "event" ? 1 : 2));

    expect(dispose).toHaveBeenCalledOnce();
    expect(remaining).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
    expect(invoke).toHaveBeenCalledOnce();
  });

  it("skips a gap callback unsubscribed by an earlier callback", () => {
    const { api, emit } = setup();
    const remaining = vi.fn();
    api.subscribe(SUB_A, vi.fn(), { onGap: () => unsubscribe() });
    const unsubscribe = api.subscribe(SUB_A, vi.fn(), { onGap: remaining });

    emit(frame(2));

    expect(remaining).not.toHaveBeenCalled();
  });

  it("lets another gap callback resync when an earlier callback throws", () => {
    const { api, emit } = setup();
    const handler = vi.fn();
    api.subscribe(SUB_A, vi.fn(), {
      onGap: () => {
        throw new Error("callback failed");
      },
    });
    const onGap = vi.fn(() => api.resync(SUB_A, 3));
    api.subscribe(SUB_A, handler, { onGap });

    expect(() => emit(frame(2))).not.toThrow();
    expect(onGap).toHaveBeenCalledOnce();
    emit(frame(3));
    expect(handler).toHaveBeenCalledOnce();
  });
});
