import { describe, expect, it, vi } from "vitest";
import { EVENT_BUFFER_LIMIT, EVENT_CANCEL_CHANNEL, EVENT_CHANNEL, createEventApi } from "./index.js";
import type { EventApi, EventBridge, SubscribeOptions } from "./index.js";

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

/** The fake main process answers `shared.getEvents` with `path.projectId` as the subscription id. */
function fakeBridge(): EventBridge {
  return {
    shared: {
      getEvents: async (payload) => ({
        bridgeVersion: 1,
        requestId: UUID,
        rendererSessionId: SESSION,
        method: "shared.getEvents",
        ok: true,
        statusCode: 200,
        result: { subscriptionId: payload.path.projectId, cursor: null },
      }),
    },
  };
}

function subscribeTo(
  api: EventApi,
  id: string,
  handler: (event: never) => void,
  options?: SubscribeOptions,
) {
  return api.subscribe({ path: { projectId: id } }, handler as never, options);
}

function setup() {
  const listeners = new Set<(frame: unknown) => void>();
  const invoke = vi.fn(async (_c: string, _e: unknown) => ({}));
  const transport = {
    on: (_c: string, l: (frame: unknown) => void) => void listeners.add(l),
    off: (_c: string, l: (frame: unknown) => void) => void listeners.delete(l),
    invoke,
  };
  const api = createEventApi(transport, { rendererSessionId: SESSION }, fakeBridge());
  const emit = (f: unknown) => [...listeners].forEach((l) => l(f));
  return { api, emit, listeners, invoke };
}

describe("createEventApi", () => {
  it("delivers only the parsed event to the handler", async () => {
    const { api, emit } = setup();
    const handler = vi.fn();
    await subscribeTo(api, SUB_A, handler);
    emit(frame(1));
    expect(handler).toHaveBeenCalledOnce();
    expect(handler.mock.calls[0]).toHaveLength(1);
    const arg = handler.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(arg["eventId"]).toBe(eventId(1));
    expect("sender" in arg).toBe(false);
    expect("rendererSessionId" in arg).toBe(false);
  });

  it("drops frames from another session", async () => {
    const { api, emit } = setup();
    const handler = vi.fn();
    await subscribeTo(api, SUB_A, handler);
    emit(frame(1, { rendererSessionId: OLD_SESSION }));
    expect(handler).not.toHaveBeenCalled();
  });

  it("drops invalid frames and unknown subscriptions", async () => {
    const { api, emit } = setup();
    const handler = vi.fn();
    await subscribeTo(api, SUB_A, handler);
    emit(frame(1, { bridgeVersion: 2 }));
    emit(frame(1, { extra: true }));
    emit("junk");
    emit(frame(1, { subscriptionId: SUB_B }));
    expect(handler).not.toHaveBeenCalled();
    emit(frame(1));
    expect(handler).toHaveBeenCalledOnce();
  });

  it("filters by event type", async () => {
    const { api, emit } = setup();
    const handler = vi.fn();
    await subscribeTo(api, SUB_A, handler, { type: "job.completed" });
    emit(frame(1));
    emit(frame(2, {}, "job.completed"));
    expect(handler).toHaveBeenCalledOnce();
  });

  it("delivers a duplicate eventId once", async () => {
    const { api, emit } = setup();
    const handler = vi.fn();
    await subscribeTo(api, SUB_A, handler);
    emit(frame(1));
    emit(frame(1));
    expect(handler).toHaveBeenCalledOnce();
  });

  it("reports a sequence gap and resumes after resync", async () => {
    const { api, emit } = setup();
    const handler = vi.fn();
    const onGap = vi.fn();
    await subscribeTo(api, SUB_A, handler, { onGap });
    emit(frame(1));
    emit(frame(3));
    expect(onGap).toHaveBeenCalledWith({ subscriptionId: SUB_A, expected: 2, received: 3 });
    expect(handler).toHaveBeenCalledOnce();
    api.resync(SUB_A, 4);
    emit(frame(4));
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("keeps other handlers when one unsubscribes and cancels only after the last", async () => {
    const { api, emit, invoke } = setup();
    const a = vi.fn();
    const b = vi.fn();
    const offA = await subscribeTo(api, SUB_A, a);
    const offB = await subscribeTo(api, SUB_A, b);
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

  it("disposeAll removes the transport listener, cancels every subscription and blocks subscribe", async () => {
    const { api, emit, listeners, invoke } = setup();
    const a = vi.fn();
    const b = vi.fn();
    await subscribeTo(api, SUB_A, a);
    await subscribeTo(api, SUB_B, b);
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
    await expect(subscribeTo(api, SUB_A, a)).rejects.toThrow();
  });

  it("registers on the event channel and has no session parameter", async () => {
    const on = vi.fn();
    const api = createEventApi(
      { on, off: vi.fn(), invoke: vi.fn(async () => ({})) },
      { rendererSessionId: SESSION },
      fakeBridge(),
    );
    expect(on).toHaveBeenCalledWith(EVENT_CHANNEL, expect.any(Function));
    expect(api.subscribe.length).toBeLessThanOrEqual(3);
    expect(Object.isFrozen(api)).toBe(true);
  });

  it.each(["event", "gap"])("stops pending %s callbacks when a callback disposes the API", async (kind) => {
    const { api, emit, listeners, invoke } = setup();
    const dispose = vi.fn(() => api.disposeAll());
    const remaining = vi.fn();
    await subscribeTo(api, SUB_A, kind === "event" ? dispose : vi.fn(), { onGap: dispose });
    await subscribeTo(api, SUB_A, kind === "event" ? remaining : vi.fn(), { onGap: remaining });

    emit(frame(kind === "event" ? 1 : 2));

    expect(dispose).toHaveBeenCalledOnce();
    expect(remaining).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
    expect(invoke).toHaveBeenCalledOnce();
  });

  it("skips a gap callback unsubscribed by an earlier callback", async () => {
    const { api, emit } = setup();
    const remaining = vi.fn();
    await subscribeTo(api, SUB_A, vi.fn(), { onGap: () => unsubscribe() });
    const unsubscribe = await subscribeTo(api, SUB_A, vi.fn(), { onGap: remaining });

    emit(frame(2));

    expect(remaining).not.toHaveBeenCalled();
  });

  it("lets another gap callback resync when an earlier callback throws", async () => {
    const { api, emit } = setup();
    const handler = vi.fn();
    await subscribeTo(api, SUB_A, vi.fn(), {
      onGap: () => {
        throw new Error("callback failed");
      },
    });
    const onGap = vi.fn(() => api.resync(SUB_A, 3));
    await subscribeTo(api, SUB_A, handler, { onGap });

    expect(() => emit(frame(2))).not.toThrow();
    expect(onGap).toHaveBeenCalledOnce();
    emit(frame(3));
    expect(handler).toHaveBeenCalledOnce();
  });

  describe("subscription startup", () => {
    function deferredSetup(onDiagnostic?: (d: unknown) => void) {
      const base = setup();
      let resolveCall!: (id: string) => void;
      const getEvents = vi.fn(
        (payload: Parameters<EventBridge["shared"]["getEvents"]>[0]) =>
          new Promise<Awaited<ReturnType<EventBridge["shared"]["getEvents"]>>>((resolve) => {
            resolveCall = (id) =>
              resolve({
                bridgeVersion: 1,
                requestId: UUID,
                rendererSessionId: SESSION,
                method: "shared.getEvents",
                ok: true,
                statusCode: 200,
                result: { subscriptionId: id, cursor: null },
              });
            void payload;
          }),
      );
      const listeners = new Set<(f: unknown) => void>();
      const api = createEventApi(
        {
          on: (_c, l) => void listeners.add(l),
          off: (_c, l) => void listeners.delete(l),
          invoke: base.invoke,
        },
        { rendererSessionId: SESSION, ...(onDiagnostic ? { onDiagnostic } : {}) },
        { shared: { getEvents } },
      );
      const emit = (f: unknown) => [...listeners].forEach((l) => l(f));
      return { api, emit, getEvents, resolve: (id: string) => resolveCall(id), invoke: base.invoke };
    }

    it("issues one getEvents call and routes by the returned id", async () => {
      const { api, emit, getEvents, resolve } = deferredSetup();
      const handler = vi.fn();
      const pending = api.subscribe({ path: { projectId: UUID } }, handler);
      expect(getEvents).toHaveBeenCalledOnce();
      resolve(SUB_B);
      await pending;
      emit(frame(1)); // SUB_A is not ours
      expect(handler).not.toHaveBeenCalled();
      emit(frame(1, { subscriptionId: SUB_B }));
      expect(handler).toHaveBeenCalledOnce();
      expect(getEvents).toHaveBeenCalledOnce();
    });

    it("dispose cancels the id returned by main", async () => {
      const { api, resolve, invoke } = deferredSetup();
      const pending = api.subscribe({ path: { projectId: UUID } }, vi.fn());
      resolve(SUB_B);
      (await pending)();
      expect(invoke).toHaveBeenCalledWith(EVENT_CANCEL_CHANNEL, {
        bridgeVersion: 1,
        rendererSessionId: SESSION,
        subscriptionId: SUB_B,
      });
    });

    it("replays events 1-3 delivered before getEvents resolved, in order", async () => {
      const { api, emit, resolve } = deferredSetup();
      const seen: string[] = [];
      const pending = api.subscribe({ path: { projectId: UUID } }, (e) => void seen.push(e.eventId));
      for (const n of [1, 2, 3]) emit(frame(n));
      expect(seen).toEqual([]);
      resolve(SUB_A);
      await pending;
      expect(seen).toEqual([eventId(1), eventId(2), eventId(3)]);
      emit(frame(4));
      expect(seen).toHaveLength(4);
    });

    it("bounds the buffer, dropping the oldest frame with a BUFFER_OVERFLOW diagnostic", async () => {
      const diagnostic = vi.fn();
      const { api, emit, resolve } = deferredSetup(diagnostic);
      const handler = vi.fn();
      const pending = api.subscribe({ path: { projectId: UUID } }, handler);
      for (let n = 1; n <= EVENT_BUFFER_LIMIT + 1; n++) emit(frame(n));
      expect(diagnostic).toHaveBeenCalledOnce();
      expect(diagnostic).toHaveBeenCalledWith({ code: "BUFFER_OVERFLOW", dropped: 1 });
      resolve(SUB_A);
      await pending;
      // Sequence 1 was dropped, so the first buffered frame is a gap.
      expect(handler).not.toHaveBeenCalled();
    });

    it("discards buffered frames on dispose", async () => {
      const { api, emit, resolve } = deferredSetup();
      const handler = vi.fn();
      const pending = api.subscribe({ path: { projectId: UUID } }, handler);
      emit(frame(1));
      api.disposeAll();
      resolve(SUB_A);
      await expect(pending).rejects.toThrow();
      expect(handler).not.toHaveBeenCalled();
    });

    it("rejects when main answers with an error frame", async () => {
      const api = createEventApi(
        { on: vi.fn(), off: vi.fn(), invoke: vi.fn(async () => ({})) },
        { rendererSessionId: SESSION },
        {
          shared: {
            getEvents: async () => ({
              bridgeVersion: 1,
              requestId: UUID,
              rendererSessionId: SESSION,
              method: "shared.getEvents",
              ok: false,
              statusCode: 403,
              error: { code: "X", message: "m", correlationId: UUID, retryable: false },
            }),
          },
        },
      );
      await expect(api.subscribe({ path: { projectId: UUID } }, vi.fn())).rejects.toThrow();
    });
  });
});
