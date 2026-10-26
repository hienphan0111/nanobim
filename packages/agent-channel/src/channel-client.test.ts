import { Duplex, PassThrough } from "node:stream";
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  AgentChannelClient,
  AgentChannelError,
  type ChannelClock,
  FrameDecoder,
  FrameError,
  MAX_REQUEST_TIMEOUT_MS,
  encodeFrame,
} from "./index.js";

interface Timer {
  at: number;
  fn: () => void;
}

class FakeClock implements ChannelClock {
  now = 0;
  timers = new Set<Timer>();
  setTimeout(fn: () => void, ms: number): unknown {
    const t = { at: this.now + ms, fn };
    this.timers.add(t);
    return t;
  }
  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as Timer);
  }
  advance(ms: number): void {
    this.now += ms;
    for (const t of [...this.timers]) {
      if (t.at <= this.now && this.timers.delete(t)) t.fn();
    }
  }
}

function makePair() {
  const toAgent = new PassThrough();
  const fromAgent = new PassThrough();
  const stream = Duplex.from({ readable: fromAgent, writable: toAgent });
  const decoder = new FrameDecoder();
  const received: Array<Record<string, unknown>> = [];
  toAgent.on("data", (chunk: Buffer) => {
    for (const m of decoder.push(chunk)) received.push(m as Record<string, unknown>);
  });
  const reply = (obj: unknown) => fromAgent.write(encodeFrame(obj));
  return { stream, toAgent, fromAgent, received, reply };
}

const tick = () => new Promise<void>((r) => setImmediate(r));

async function codeOf(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
    return undefined;
  } catch (e) {
    return e instanceof AgentChannelError ? e.code : "OTHER";
  }
}

describe("AgentChannelClient", () => {
  it("resolves out-of-order replies to the right request", async () => {
    const { stream, received, reply } = makePair();
    const client = new AgentChannelClient(stream, new FakeClock());
    const a = client.request({ op: "a" }, 1000);
    const b = client.request({ op: "b" }, 1000);
    await tick();
    const [ma, mb] = received;
    reply({ requestId: mb?.requestId, v: "B" });
    reply({ requestId: ma?.requestId, v: "A" });
    const rb = await b;
    const ra = await a;
    expect(ra.reply).toMatchObject({ v: "A" });
    expect(rb.reply).toMatchObject({ v: "B" });
    expect(ra.requestId).toBe(ma?.requestId);
    expect(ma?.op).toBe("a");
  });

  it("rejects on timeout and ignores the late reply", async () => {
    const { stream, received, reply } = makePair();
    const clock = new FakeClock();
    const client = new AgentChannelClient(stream, clock);
    const p = client.request({}, 100);
    await tick();
    const id = received[0]?.requestId;
    clock.advance(100);
    expect(await codeOf(p)).toBe("DEADLINE_EXCEEDED");
    reply({ requestId: id });
    const q = client.request({}, 100);
    await tick();
    reply({ requestId: received[1]?.requestId, ok: 1 });
    expect((await q).reply).toMatchObject({ ok: 1 });
    expect(stream.destroyed).toBe(false);
  });

  it("clamps the deadline to the maximum", async () => {
    const { stream } = makePair();
    const clock = new FakeClock();
    const client = new AgentChannelClient(stream, clock);
    const p = client.request({}, 10 ** 9);
    clock.advance(MAX_REQUEST_TIMEOUT_MS);
    expect(await codeOf(p)).toBe("DEADLINE_EXCEEDED");
  });

  it("rejects the 33rd concurrent request with BACKPRESSURE", async () => {
    const { stream, received } = makePair();
    const client = new AgentChannelClient(stream, new FakeClock());
    const ps = Array.from({ length: 32 }, () => client.request({}, 1000));
    expect(await codeOf(client.request({}, 1000))).toBe("BACKPRESSURE");
    await tick();
    expect(received).toHaveLength(32);
    client.close();
    for (const p of ps) expect(await codeOf(p)).toBe("CHANNEL_CLOSED");
  });

  it.each([
    ["oversize", Buffer.from([0x80, 0x84, 0x1e, 0])],
    ["invalid JSON", Buffer.from([1, 0, 0, 0, 0x7b])],
    ["invalid UTF-8", Buffer.from([1, 0, 0, 0, 0xff])],
  ])("destroys the stream and rejects all pending on an %s frame", async (_label, frame) => {
    const { stream, fromAgent } = makePair();
    const client = new AgentChannelClient(stream, new FakeClock());
    const a = client.request({}, 1000);
    const b = client.request({}, 1000);
    fromAgent.write(frame);
    expect(await codeOf(a)).toBe("CHANNEL_CLOSED");
    expect(await codeOf(b)).toBe("CHANNEL_CLOSED");
    expect(stream.destroyed).toBe(true);
    expect(await codeOf(client.request({}, 1000))).toBe("CHANNEL_CLOSED");
  });

  it.each([[0], ["abc"], [2], [1.5], [-1], [undefined]])(
    "treats reply id %s that was never issued as fatal",
    async (bad) => {
      const { stream, reply } = makePair();
      const client = new AgentChannelClient(stream, new FakeClock());
      // first request gets id 1, so next counter value is 2
      const a = client.request({}, 1000);
      reply({ requestId: bad });
      expect(await codeOf(a)).toBe("CHANNEL_CLOSED");
      expect(stream.destroyed).toBe(true);
    },
  );

  it("routes notification frames to onNotification and keeps the channel open", async () => {
    const { stream, received, reply } = makePair();
    const seen: unknown[] = [];
    const client = new AgentChannelClient(stream, new FakeClock(), (n) => seen.push(n));
    const a = client.request({}, 1000);
    reply({ kind: "notification", type: "lane.status", payload: { lane: 1 } });
    await tick();
    expect(seen).toEqual([{ kind: "notification", type: "lane.status", payload: { lane: 1 } }]);
    expect(stream.destroyed).toBe(false);
    reply({ requestId: received[0]?.requestId });
    expect((await a).requestId).toBe(1);
  });

  it("preserves protocol errors on the stream when no request is pending", async () => {
    const { stream, reply } = makePair();
    const client = new AgentChannelClient(stream, new FakeClock());
    const failure = new Promise<Error>((resolve) => stream.once("error", resolve));
    reply({ ok: true, result: {} });
    const cause = await failure;
    expect(cause).toBeInstanceOf(FrameError);
    expect(cause).toMatchObject({ code: "INVALID_JSON" });
    expect(stream.destroyed).toBe(true);
    expect(client.pendingCount).toBe(0);
    await expect(client.request({}, 1000)).rejects.toMatchObject({
      code: "CHANNEL_CLOSED",
      cause,
    });
  });

  it("still closes on an unknown requestId even if kind is notification", async () => {
    const { stream, reply } = makePair();
    const seen: unknown[] = [];
    const client = new AgentChannelClient(stream, new FakeClock(), (n) => seen.push(n));
    const a = client.request({}, 1000);
    reply({ kind: "notification", type: "x", payload: 1, requestId: 77 });
    expect(await codeOf(a)).toBe("CHANNEL_CLOSED");
    expect(seen).toEqual([]);
  });

  it.each([
    ["missing payload", { kind: "notification", type: "x" }],
    ["empty type", { kind: "notification", type: "", payload: null }],
    ["long type", { kind: "notification", type: "x".repeat(201), payload: null }],
    ["extra field", { kind: "notification", type: "x", payload: null, extra: true }],
    ["known requestId", { kind: "notification", type: "x", payload: null, requestId: 1 }],
  ])("closes on a notification with %s", async (_label, frame) => {
    const { stream, reply } = makePair();
    const seen: unknown[] = [];
    const client = new AgentChannelClient(stream, new FakeClock(), (n) => seen.push(n));
    const pending = codeOf(client.request({}, 1000));
    reply(frame);
    expect(await pending).toBe("CHANNEL_CLOSED");
    expect(stream.destroyed).toBe(true);
    expect(seen).toEqual([]);
  });

  it("accepts a notification with a null payload and a maximum-length type", async () => {
    const { stream, reply } = makePair();
    const seen: unknown[] = [];
    const client = new AgentChannelClient(stream, new FakeClock(), (n) => seen.push(n));
    const frame = { kind: "notification", type: "x".repeat(200), payload: null };
    reply(frame);
    await tick();
    expect(seen).toEqual([frame]);
    expect(stream.destroyed).toBe(false);
    client.close();
  });

  it("treats a non-object reply as fatal", async () => {
    const { stream, reply } = makePair();
    const client = new AgentChannelClient(stream, new FakeClock());
    const a = client.request({}, 1000);
    reply([1]);
    expect(await codeOf(a)).toBe("CHANNEL_CLOSED");
  });

  it("close() rejects pending and ends the stream", async () => {
    const { stream } = makePair();
    const client = new AgentChannelClient(stream, new FakeClock());
    const a = client.request({}, 1000);
    client.close();
    expect(await codeOf(a)).toBe("CHANNEL_CLOSED");
    expect(stream.writableEnded).toBe(true);
  });

  it("never writes queued frames whose deadline passed while the writer was stalled", async () => {
    const written: Buffer[] = [];
    let drainCb: (() => void) | undefined;
    const stream = new Duplex({
      read() {},
      write(chunk: Buffer, _enc, cb) {
        written.push(chunk);
        drainCb = cb;
      },
      highWaterMark: 1,
    });
    const clock = new FakeClock();
    const client = new AgentChannelClient(stream, clock);
    const ps = Array.from({ length: 32 }, () => client.request({}, 100));
    await tick();
    expect(written).toHaveLength(1);
    clock.advance(100);
    for (const p of ps) expect(await codeOf(p)).toBe("DEADLINE_EXCEEDED");
    // slots are free again
    const ps2 = Array.from({ length: 8 }, () => client.request({}, 100));
    clock.advance(100);
    for (const p of ps2) expect(await codeOf(p)).toBe("DEADLINE_EXCEEDED");
    expect(client.queuedCount).toBe(0);
    drainCb?.();
    await tick();
    await tick();
    expect(written).toHaveLength(1);
  });

  it("waits for drain before writing further frames", async () => {
    const written: Buffer[] = [];
    const cbs: Array<() => void> = [];
    const stream = new Duplex({
      read() {},
      write(chunk: Buffer, _enc, cb) {
        written.push(chunk);
        cbs.push(cb);
      },
      highWaterMark: 1,
    });
    const client = new AgentChannelClient(stream, new FakeClock());
    for (let i = 0; i < 3; i++) void client.request({}, 1000).catch(() => undefined);
    await tick();
    expect(written).toHaveLength(1);
    cbs.shift()?.();
    await tick();
    expect(written.length).toBeGreaterThanOrEqual(2);
  });

  it("removes settled requests from the queue while the writer is stalled", async () => {
    const written: Buffer[] = [];
    const stream = new Duplex({
      read() {},
      write(chunk: Buffer, _enc, _cb) {
        written.push(chunk);
      },
      highWaterMark: 1,
    });
    const clock = new FakeClock();
    const client = new AgentChannelClient(stream, clock);
    const first = codeOf(client.request({}, 1000));
    for (let id = 2; id <= 2001; id++) {
      const pending = client.request({}, 1000);
      expect(client.queuedCount).toBe(1);
      stream.emit("data", encodeFrame({ requestId: id }));
      expect((await pending).requestId).toBe(id);
      expect(client.queuedCount).toBe(0);
    }
    expect(client.pendingCount).toBe(1);
    expect(clock.timers.size).toBe(1);
    expect(written).toHaveLength(1);
    client.close();
    expect(await first).toBe("CHANNEL_CLOSED");
    stream.destroy();
  });

  it("rejects serialization hooks that could replace the assigned wire id", async () => {
    const { stream, received, reply } = makePair();
    const clock = new FakeClock();
    const client = new AgentChannelClient(stream, clock);
    const live = client.request({}, 1000);
    const rejection = expect(client.request({ toJSON: () => ({ requestId: 999 }) }, 100))
      .rejects.toThrow(TypeError);
    clock.advance(100);
    await rejection;
    await tick();
    expect(received).toHaveLength(1);
    expect(client.pendingCount).toBe(1);
    reply({ requestId: received[0]?.requestId });
    expect((await live).requestId).toBe(1);
    client.close();
  });

  it("excludes caller-supplied request ids from the request type", () => {
    type Message = Parameters<AgentChannelClient["request"]>[0];
    expectTypeOf<{ requestId: number }>().not.toMatchTypeOf<Message>();
    expectTypeOf<{ requestId: string }>().not.toMatchTypeOf<Message>();
  });

  it("keeps tracked state O(pending) and drops replies for 2000 timed-out ids", async () => {
    const { stream, received, reply } = makePair();
    const clock = new FakeClock();
    const client = new AgentChannelClient(stream, clock);
    for (let i = 0; i < 2000; i++) {
      const p = client.request({}, 10);
      clock.advance(10);
      expect(await codeOf(p)).toBe("DEADLINE_EXCEEDED");
    }
    expect(client.pendingCount).toBe(0);
    expect(client.queuedCount).toBe(0);
    const live = client.request({}, 1000);
    await tick();
    for (const m of received.slice(0, 2000)) reply({ requestId: m.requestId });
    reply({ requestId: received[2000]?.requestId, live: true });
    expect((await live).reply).toMatchObject({ live: true });
    expect(stream.destroyed).toBe(false);
  });

  it("assigns unique increasing wire ids over 10000 requests", async () => {
    const { stream, received } = makePair();
    const clock = new FakeClock();
    const client = new AgentChannelClient(stream, clock);
    for (let i = 0; i < 10_000; i++) {
      const p = client.request({}, 1);
      clock.advance(1);
      await codeOf(p);
    }
    await tick();
    const ids = received.map((m) => m.requestId as number);
    expect(ids).toHaveLength(10_000);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids[0]).toBe(1);
    for (let i = 1; i < ids.length; i++) expect(ids[i]).toBeGreaterThan(ids[i - 1] as number);
  });

  it("does not let callers override requestId", async () => {
    const { stream, received } = makePair();
    const client = new AgentChannelClient(stream, new FakeClock());
    void client.request({ requestId: 99, x: 1 } as object, 100).catch(() => undefined);
    await tick();
    expect(received[0]?.requestId).toBe(1);
    expect(received[0]?.x).toBe(1);
  });
});
