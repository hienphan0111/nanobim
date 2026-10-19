import { describe, expect, it, vi } from "vitest";
import { BRIDGE_LIMITS, BRIDGE_VERSION } from "@mach-bim/bridge-core";
import type { BridgeCommand } from "@mach-bim/bridge-core";
import { validate } from "@mach-bim/contracts";
import { AuthSession, InMemoryCredentialVault } from "@mach-bim/desktop-auth";
import { EVENT_CHANNEL } from "@mach-bim/desktop-preload";
import { createAppDispatcher } from "./dispatcher.js";
import { SseParser, createEventStreamSource, createGetEventsHandler } from "./event-stream.js";
import type { EventSink, EventStreamInit } from "./event-stream.js";
import { createEventCancelHandler } from "./events.js";
import { createSessionIssuer } from "./session.js";

const PROJECT = "00000000-0000-4000-8000-0000000000a1";
const TOKEN = "TOKEN-SENTINEL-xyz";
const SESSION_A = "00000000-0000-4000-8000-00000000000a";
const SESSION_B = "00000000-0000-4000-8000-00000000000b";
const enc = new TextEncoder();
const flush = () => new Promise((r) => setTimeout(r, 0));
const settle = async () => {
  for (let i = 0; i < 10; i++) await flush();
};

const envelope = (n: number, over: Record<string, unknown> = {}) => ({
  eventId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  type: "issue.created",
  schemaVersion: "2.1",
  aggregateId: "00000000-0000-4000-8000-000000000101",
  aggregateRevision: 1,
  projectId: PROJECT,
  occurredAt: "2026-10-14T14:00:00Z",
  correlationId: "00000000-0000-4000-8000-000000000101",
  causationId: null,
  payload: {},
  ...over,
});
const sse = (e: unknown) => `id: x\ndata: ${JSON.stringify(e)}\n\n`;

/** A response whose body the test feeds by hand. */
function liveBody() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (c) => (controller = c) });
  return {
    body,
    push: (text: string) => controller.enqueue(enc.encode(text)),
    end: () => controller.close(),
  };
}

function fakeSink(id: number) {
  const listeners: Array<() => void> = [];
  let destroyed = false;
  const sink = {
    id,
    isDestroyed: () => destroyed,
    send: vi.fn<(channel: string, frame: unknown) => void>(),
    once: (_e: "destroyed", l: () => void) => void listeners.push(l),
    removeListener: (_e: "destroyed", l: () => void) => void listeners.splice(listeners.indexOf(l), 1),
  } satisfies EventSink;
  return {
    sink,
    destroy: () => {
      destroyed = true;
      [...listeners].forEach((l) => l());
    },
  };
}

function command(session: string, payload: Record<string, unknown> = { path: { projectId: PROJECT } }, n = 1): BridgeCommand {
  return {
    bridgeVersion: BRIDGE_VERSION,
    requestId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    rendererSessionId: session,
    method: "shared.getEvents",
    timeoutMs: 1000,
    payload,
  };
}

function setup(opts: { token?: string | undefined; max?: number } = {}) {
  const ids = [SESSION_A, SESSION_B];
  const issuer = createSessionIssuer(() => ids.shift() ?? SESSION_B);
  issuer.reserve();
  issuer.registry.open(1, 1);
  const a = fakeSink(1);
  const b = fakeSink(2);
  const sinks = new Map<string, EventSink>([[SESSION_A, a.sink]]);
  const logs: string[] = [];
  const calls: Array<{ url: string; init: EventStreamInit }> = [];
  const responses: Array<() => Response | Promise<Response>> = [];
  const fetch = vi.fn(async (url: string, init: EventStreamInit) => {
    calls.push({ url, init });
    const next = responses.shift();
    if (!next) return new Promise<Response>(() => undefined);
    return next();
  });
  const sleeps: number[] = [];
  const source = createEventStreamSource({
    baseUrl: "https://api.example",
    getAccessToken: () => ("token" in opts ? opts.token : TOKEN),
    fetch,
    registry: issuer.registry,
    getSink: (s) => sinks.get(s),
    log: (l) => logs.push(l),
    sleep: async (ms) => void sleeps.push(ms),
    ...(opts.max !== undefined ? { maxSubscriptionsPerSession: opts.max } : {}),
  });
  return { source, issuer, a, b, sinks, logs, calls, responses, fetch, sleeps, handler: createGetEventsHandler(source) };
}

const frames = (sink: { send: { mock: { calls: unknown[][] } } }) => sink.send.mock.calls.map((c) => c[1] as Record<string, unknown>);

describe("SseParser", () => {
  it("handles id, multi-line data, comments, CRLF and chunk boundaries", () => {
    const p = new SseParser();
    expect(p.push(": hb\r\n\r\nid: 5\r\nda")).toEqual([]);
    expect(p.push("ta: a\r\ndata:b\r")).toEqual([]);
    expect(p.push("\n\r\n")).toEqual([{ id: "5", data: "a\nb" }]);
    expect(p.push("event: x\n\n")).toEqual([]);
  });

  it("throws when a line exceeds the cap", () => {
    expect(() => new SseParser(16).push("data: " + "x".repeat(32))).toThrow();
  });
});

describe("event stream source", () => {
  it("relays two frames with sequence 1 and 2, bearer auth and no token leakage", async () => {
    const t = setup();
    const live = liveBody();
    t.responses.push(() => new Response(live.body, { status: 200 }));
    const out = await t.handler(command(SESSION_A, { path: { projectId: PROJECT }, query: { afterEventId: "cur" } }));
    expect(out).toMatchObject({ ok: true, result: { cursor: "cur" } });
    const subscriptionId = (out as { result: { subscriptionId: string } }).result.subscriptionId;
    live.push(": heartbeat\n\n");
    live.push(sse(envelope(1)) + sse(envelope(2)));
    await settle();
    const sent = frames(t.a.sink);
    expect(sent).toHaveLength(2);
    expect(sent.map((f) => f["sequence"])).toEqual([1, 2]);
    expect(sent[0]).toMatchObject({ bridgeVersion: 1, rendererSessionId: SESSION_A, subscriptionId, event: envelope(1) });
    for (const f of sent) expect(validate("desktop-event", f).ok).toBe(true);
    expect(t.a.sink.send.mock.calls[0]![0]).toBe(EVENT_CHANNEL);
    expect(t.calls[0]!.init.headers["Authorization"]).toBe(`Bearer ${TOKEN}`);
    expect(t.calls[0]!.url).toContain(`/projects/${PROJECT}/events?afterEventId=cur`);
    const everything = JSON.stringify([out, sent, t.logs]);
    expect(everything).not.toContain(TOKEN);
  });

  it("drops invalid JSON, invalid envelopes and wrong-project envelopes without consuming sequence", async () => {
    const t = setup();
    const live = liveBody();
    t.responses.push(() => new Response(live.body, { status: 200 }));
    await t.handler(command(SESSION_A));
    live.push("data: {not json\n\n");
    live.push(sse({ eventId: "nope" }));
    live.push(sse(envelope(7, { projectId: "00000000-0000-4000-8000-0000000000ff" })));
    live.push(sse(envelope(2)));
    await settle();
    expect(frames(t.a.sink).map((f) => f["sequence"])).toEqual([1]);
    expect(t.logs).toHaveLength(3);
    expect(t.logs.join("")).not.toContain("not json");
  });

  it("reconnects with Last-Event-ID, backoff and continuing sequence", async () => {
    const t = setup();
    const first = liveBody();
    const second = liveBody();
    t.responses.push(() => new Response(first.body, { status: 200 }), () => new Response(second.body, { status: 200 }));
    await t.handler(command(SESSION_A, { path: { projectId: PROJECT }, query: { afterEventId: "old" } }));
    first.push(sse(envelope(1)));
    await settle();
    first.end();
    await settle();
    expect(t.sleeps).toEqual([1000]);
    expect(t.calls[1]!.init.headers["Last-Event-ID"]).toBe(envelope(1).eventId);
    expect(t.calls[1]!.url).not.toContain("afterEventId");
    second.push(sse(envelope(2)));
    await settle();
    expect(frames(t.a.sink).map((f) => f["sequence"])).toEqual([1, 2]);
  });

  it("backs off exponentially up to 30 s on repeated network errors", async () => {
    const t = setup();
    for (let i = 0; i < 8; i++) t.responses.push(() => Promise.reject(new Error(`boom ${TOKEN}`)));
    await t.handler(command(SESSION_A));
    await settle();
    expect(t.sleeps.slice(0, 8)).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
    expect(t.logs.join("")).not.toContain(TOKEN);
  });

  it("on 410 reopens without Last-Event-ID and leaves a one-number gap", async () => {
    const t = setup();
    const first = liveBody();
    const third = liveBody();
    t.responses.push(
      () => new Response(first.body, { status: 200 }),
      () => new Response(null, { status: 410 }),
      () => new Response(third.body, { status: 200 }),
    );
    await t.handler(command(SESSION_A));
    first.push(sse(envelope(1)));
    await settle();
    first.end();
    await settle();
    expect(t.calls[1]!.init.headers["Last-Event-ID"]).toBe(envelope(1).eventId);
    expect(t.calls[2]!.init.headers["Last-Event-ID"]).toBeUndefined();
    third.push(sse(envelope(2)));
    await settle();
    expect(frames(t.a.sink).map((f) => f["sequence"])).toEqual([1, 3]);
  });

  it.each([401, 403])("closes without retry on %i", async (status) => {
    const t = setup();
    t.responses.push(() => new Response(null, { status }));
    await t.handler(command(SESSION_A));
    await settle();
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(t.sleeps).toEqual([]);
    expect(t.a.sink.send).not.toHaveBeenCalled();
  });

  it("closes the stream when a line exceeds the cap", async () => {
    const t = setup();
    const live = liveBody();
    t.responses.push(() => new Response(live.body, { status: 200 }));
    await t.handler(command(SESSION_A));
    live.push("data: " + "x".repeat(BRIDGE_LIMITS.maxFrameBytes + 1));
    await settle();
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(t.sleeps).toEqual([]);
  });

  describe("teardown", () => {
    const start = async (t: ReturnType<typeof setup>) => {
      const live = liveBody();
      t.responses.push(() => new Response(live.body, { status: 200 }));
      const out = await t.handler(command(SESSION_A));
      const id = (out as { result: { subscriptionId: string } }).result.subscriptionId;
      live.push(sse(envelope(1)));
      await settle();
      return { live, id };
    };
    const expectSilent = async (t: ReturnType<typeof setup>, live: ReturnType<typeof liveBody>) => {
      expect(t.calls[0]!.init.signal.aborted).toBe(true);
      live.push(sse(envelope(2)));
      await settle();
      expect(t.a.sink.send).toHaveBeenCalledTimes(1);
    };

    it("aborts on cancel via EVENT_CANCEL_CHANNEL", async () => {
      const t = setup();
      const { live, id } = await start(t);
      const cancel = createEventCancelHandler(t.issuer.registry, t.source);
      const mainFrame = { frameTreeNodeId: 1, url: "app://mach-bim/index.html" };
      await cancel({ sender: { id: 1, mainFrame }, senderFrame: mainFrame } as never, {
        bridgeVersion: BRIDGE_VERSION,
        rendererSessionId: SESSION_A,
        subscriptionId: id,
      });
      await expectSilent(t, live);
    });

    it("ignores a cancel from another session", async () => {
      const t = setup();
      const { id } = await start(t);
      t.source.cancel(SESSION_B, id);
      expect(t.calls[0]!.init.signal.aborted).toBe(false);
    });

    it("aborts on closeAll (sign-out)", async () => {
      const t = setup();
      const { live } = await start(t);
      t.source.closeAll();
      await expectSilent(t, live);
    });

    it("aborts when the webContents is destroyed", async () => {
      const t = setup();
      const { live } = await start(t);
      t.a.destroy();
      await expectSilent(t, live);
    });

    it("aborts when the renderer reloads into a new session", async () => {
      const t = setup();
      const { live } = await start(t);
      t.issuer.registry.close(1);
      await expectSilent(t, live);
    });
  });

  it("never sends session A's events to session B's webContents", async () => {
    const t = setup();
    t.sinks.set(SESSION_B, t.b.sink);
    t.issuer.reserve();
    t.issuer.registry.open(2, 1);
    const live = liveBody();
    t.responses.push(() => new Response(live.body, { status: 200 }));
    await t.handler(command(SESSION_A));
    live.push(sse(envelope(1)));
    await settle();
    expect(t.a.sink.send).toHaveBeenCalledTimes(1);
    expect(t.b.sink.send).not.toHaveBeenCalled();
  });

  it("rejects the 9th concurrent subscription with IPC_LIMIT_EXCEEDED and no fetch", async () => {
    const t = setup();
    for (let i = 0; i < 8; i++) expect(await t.handler(command(SESSION_A))).toMatchObject({ ok: true });
    await settle();
    expect(t.fetch).toHaveBeenCalledTimes(8);
    expect(await t.handler(command(SESSION_A))).toMatchObject({ ok: false, error: { code: "IPC_LIMIT_EXCEEDED" } });
    expect(t.fetch).toHaveBeenCalledTimes(8);
  });

  it("rejects an invalid cursor with 400", async () => {
    const t = setup();
    const out = await t.handler(command(SESSION_A, { path: { projectId: PROJECT }, header: { "Last-Event-ID": "a\nb" } }));
    expect(out).toMatchObject({ ok: false, statusCode: 400 });
    expect(t.fetch).not.toHaveBeenCalled();
  });
});

describe("shared.getEvents dispatch", () => {
  it("answers 403 CAPABILITY_NOT_ENABLED when signed out and registers the method when signed in", async () => {
    const t = setup();
    const vault = new InMemoryCredentialVault();
    const session = new AuthSession({ vault, now: () => 0 });
    const controller = { signIn: async () => ({ ok: true as const }), signOut: async () => undefined, authState: () => session.state() };
    const dispatcher = createAppDispatcher(undefined, {
      auth: { controller, session },
      backend: { baseUrl: "https://api.example", fetch: vi.fn() },
      events: t.source,
    });
    const ctx = {
      expectedSessionId: SESSION_A,
      sender: { webContentsId: 1, frameId: 1, isMainFrame: true, origin: "app://mach-bim" },
      boundWebContentsId: 1,
      boundFrameId: 1,
    };
    const raw = JSON.stringify({
      bridgeVersion: BRIDGE_VERSION,
      requestId: "00000000-0000-4000-8000-000000000001",
      rendererSessionId: SESSION_A,
      method: "shared.getEvents",
      timeoutMs: 1000,
      payload: { path: { projectId: PROJECT } },
    });
    expect(await dispatcher.dispatch(raw, ctx)).toMatchObject({ ok: false, statusCode: 403, error: { code: "CAPABILITY_NOT_ENABLED" } });
    await session.signIn({ accessToken: TOKEN, expiresAt: 1e12, userId: "u", capabilities: [] });
    t.responses.push(() => new Response(liveBody().body, { status: 200 }));
    const ok = await dispatcher.dispatch(raw.replace("0001", "0002"), ctx);
    expect(ok).toMatchObject({ ok: true, statusCode: 200, result: { cursor: null } });
  });
});
