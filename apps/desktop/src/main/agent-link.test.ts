import { readFileSync } from "node:fs";
import { Duplex, PassThrough } from "node:stream";
import { FrameDecoder, encodeFrame, type ChannelClock } from "@mach-bim/agent-channel";
import { describe, expect, it } from "vitest";
import { createAgentLink, type AgentLinkDeps, type DeviceCredentialChannel, type LocalAgentChannel, type ProjectBindingsChannel } from "./agent-link";
import type { ListeningContext } from "./agent-supervisor";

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
  async advance(ms: number): Promise<void> {
    const target = this.now + ms;
    for (;;) {
      const next = [...this.timers].filter((t) => t.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.timers.delete(next);
      this.now = next.at;
      next.fn();
      await tick();
    }
    this.now = target;
    await tick();
  }
}

const tick = async () => {
  for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
};

interface Msg {
  method: string;
  requestId: number;
  payload: Record<string, unknown>;
}

const AGENT_HASH = "a".repeat(64);
const CLIENT_HASH = "b".repeat(64);
const PIPE = "\\\\.\\pipe\\mach-bim-agent-" + "0".repeat(32);
const ctx: ListeningContext = { pipePath: PIPE, expectedAgentBuildHash: AGENT_HASH, childPid: 1 };

const BOTH = ["agent.ping", "agent.setDeviceCredential", "agent.clearDeviceCredential"];
const LOCALS = ["local.localHandshake", "local.localContext", "local.listOpenDocuments", "local.startSnapshot", "local.getSnapshotPage", "local.captureViewpoint", "local.focusViewpoint", "agent.readViewpointImage", "agent.focusTarget"];
const CRED = {
  deviceId: "00000000-0000-4000-8000-0000000000d1",
  token: "SENTINEL-TOKEN-xyz",
  expiresAt: "2026-11-25T00:00:00Z",
};

function setup(opts: {
  connectThrows?: boolean;
  clientBuildHash?: () => Promise<string>;
  onClosed?: () => void;
} = {}) {
  const channels: DeviceCredentialChannel[] = [];
  const locals: LocalAgentChannel[] = [];
  const bindingChannels: ProjectBindingsChannel[] = [];
  let closed = 0;
  const clock = new FakeClock();
  const toAgent = new PassThrough();
  const fromAgent = new PassThrough();
  const stream = Duplex.from({ readable: fromAgent, writable: toAgent });
  const decoder = new FrameDecoder();
  const received: Msg[] = [];
  toAgent.on("data", (c: Buffer) => {
    for (const m of decoder.push(c)) received.push(m as Msg);
  });
  const logs: string[] = [];
  const calls: string[] = [];
  const report = {
    ready: () => calls.push("ready"),
    offline: (r: string) => calls.push(`offline:${r}`),
    incompatible: (r: string) => calls.push(`incompatible:${r}`),
  };
  const deps: AgentLinkDeps = {
    connect: () => {
      if (opts.connectThrows) throw new Error(PIPE);
      return stream;
    },
    clock,
    clientInstanceId: "11111111-1111-4111-8111-111111111111",
    clientBuildHash: opts.clientBuildHash ?? (async () => CLIENT_HASH),
    clientProcessId: 42,
    log: (l) => logs.push(l),
    onReady: (ch, local, b) => {
      bindingChannels.push(b);
      channels.push(ch);
      locals.push(local);
    },
    onClosed: () => {
      closed++;
      opts.onClosed?.();
    },
  };
  const handle = createAgentLink(deps)(ctx, report);
  const send = (o: unknown) => fromAgent.write(encodeFrame(o));
  const ack = (over: Record<string, unknown> = {}) => ({
    bridgeVersion: 1,
    nonce: received[0]?.payload.nonce,
    agentBuildHash: AGENT_HASH,
    capabilities: ["agent.ping"],
    acceptedAt: "2026-10-26T00:00:00Z",
    ...over,
  });
  const errReply = (code: string, retryable = false) => ({
    requestId: received.at(-1)?.requestId,
    ok: false,
    error: { code, message: "x", correlationId: "22222222-2222-4222-8222-222222222222", retryable },
  });
  const okReply = (result: unknown, i = received.length - 1) => ({
    requestId: received[i]?.requestId,
    ok: true,
    result,
  });
  return { channels, locals, bindingChannels, closed: () => closed, clock, received, logs, calls, handle, send, ack, errReply, okReply, stream, fromAgent };
}

async function ready(capabilities: string[] = ["agent.ping"]) {
  const t = setup();
  await tick();
  t.send(t.okReply(t.ack({ capabilities })));
  await tick();
  return t;
}

describe("createAgentLink", () => {
  it("reports CLIENT_HASH_FAILED without leaking the hashing error", async () => {
    const sentinel = "client-image-path-sentinel";
    const t = setup({ clientBuildHash: async () => { throw new Error(sentinel); } });
    await tick();
    expect(t.calls).toEqual(["offline:CLIENT_HASH_FAILED"]);
    expect(t.received).toEqual([]);
    expect(t.stream.destroyed).toBe(true);
    expect(t.logs.join("\n")).not.toContain(sentinel);
  });

  it("sends channel.hello first with the expected fields", async () => {
    const t = setup();
    await tick();
    const m = t.received[0]!;
    expect(m.method).toBe("channel.hello");
    expect(Object.keys(m.payload).sort()).toEqual(
      [
        "channelVersion",
        "clientBuildHash",
        "clientInstanceId",
        "clientProcessId",
        "expectedAgentBuildHash",
        "nonce",
        "requestedCapabilities",
      ].sort(),
    );
    expect(m.payload.requestedCapabilities).toEqual([...BOTH, "agent.setProjectBindings", ...LOCALS]);
    expect(m.payload.clientBuildHash).toBe(CLIENT_HASH);
    expect(m.payload.expectedAgentBuildHash).toBe(AGENT_HASH);
    expect(m.payload.clientProcessId).toBe(42);
  });

  it("reports ready exactly once for a valid ack, ignoring a duplicate", async () => {
    const t = await ready();
    t.send(t.okReply(t.ack()));
    await tick();
    expect(t.calls).toEqual(["ready"]);
  });

  it.each([
    ["wrong nonce", { nonce: "f".repeat(64) }, "NONCE_MISMATCH"],
    ["wrong build hash", { agentBuildHash: "c".repeat(64) }, "AGENT_BUILD_HASH_MISMATCH"],
    ["schema-invalid ack", { bridgeVersion: 2 }, "ACK_INVALID"],
  ])("incompatible on %s", async (_n, over, code) => {
    const t = setup();
    await tick();
    t.send(t.okReply(t.ack(over)));
    await tick();
    expect(t.calls).toEqual([`incompatible:${code}`]);
  });

  it.each([
    ["AGENT_BUILD_HASH_MISMATCH", "AGENT_BUILD_HASH_MISMATCH"],
    ["PEER_MISMATCH", "PEER_MISMATCH"],
    ["HELLO_INVALID", "HELLO_INVALID"],
    ["CHANNEL_HELLO_REQUIRED", "HELLO_REJECTED"],
    ["INTERNAL", "HELLO_REJECTED"],
  ])("error reply %s -> %s", async (code, expected) => {
    const t = setup();
    await tick();
    t.send(t.errReply(code));
    await tick();
    expect(t.calls).toEqual([`incompatible:${expected}`]);
  });

  it("incompatible HELLO_REJECTED on a malformed reply frame", async () => {
    const t = setup();
    await tick();
    t.send({ requestId: t.received[0]!.requestId, ok: "yes" });
    await tick();
    expect(t.calls).toEqual(["incompatible:HELLO_REJECTED"]);
  });

  it("incompatible PROTOCOL_VIOLATION on a hello reply without requestId", async () => {
    const t = setup();
    await tick();
    t.send({ ok: true, result: {} });
    await tick();
    expect(t.calls).toEqual(["incompatible:PROTOCOL_VIOLATION"]);
  });

  it("incompatible PROTOCOL_VIOLATION on garbage during a ping", async () => {
    const t = await ready();
    await t.clock.advance(30_000);
    t.send({ ok: true, result: {} });
    await tick();
    expect(t.calls).toEqual(["ready", "incompatible:PROTOCOL_VIOLATION"]);
    expect(t.clock.timers.size).toBe(0);
  });

  it.each([
    ["missing requestId", encodeFrame({ ok: true, result: {} })],
    ["unknown requestId", encodeFrame({ requestId: 999, ok: true, result: {} })],
    ["invalid JSON", Buffer.from([1, 0, 0, 0, 0x7b])],
    ["oversize frame", Buffer.from([1, 0, 16, 0])],
    ["malformed notification", encodeFrame({ kind: "notification", type: "x" })],
  ])("incompatible PROTOCOL_VIOLATION for %s between pings", async (_label, frame) => {
    const t = await ready();
    t.fromAgent.write(frame);
    await tick();
    expect(t.calls).toEqual(["ready", "incompatible:PROTOCOL_VIOLATION"]);
    expect(t.clock.timers.size).toBe(0);
    await t.clock.advance(60_000);
    expect(t.received).toHaveLength(1);
    expect(t.calls).toEqual(["ready", "incompatible:PROTOCOL_VIOLATION"]);
  });

  it("offline PIPE_CLOSED on clean EOF between pings", async () => {
    const t = await ready();
    t.fromAgent.end();
    await tick();
    expect(t.calls).toEqual(["ready", "offline:PIPE_CLOSED"]);
    expect(t.clock.timers.size).toBe(0);
  });

  it("preserves a protocol violation while the client hash is still loading", async () => {
    let resolveHash!: (hash: string) => void;
    const hash = new Promise<string>((resolve) => {
      resolveHash = resolve;
    });
    const t = setup({ clientBuildHash: () => hash });
    t.stream.emit("data", encodeFrame({ ok: true, result: {} }));
    resolveHash(CLIENT_HASH);
    await tick();
    expect(t.calls).toEqual(["incompatible:PROTOCOL_VIOLATION"]);
    expect(t.clock.timers.size).toBe(0);
    expect(t.received).toHaveLength(0);
  });

  it("ready() calling close() synchronously schedules nothing", async () => {
    const t = setup();
    let handle: { close(): void } | undefined;
    // re-run with a reentrant report
    const calls: string[] = [];
    const clock = new FakeClock();
    const toAgent = new PassThrough();
    const fromAgent = new PassThrough();
    const stream = Duplex.from({ readable: fromAgent, writable: toAgent });
    const dec = new FrameDecoder();
    const got: Msg[] = [];
    toAgent.on("data", (c: Buffer) => {
      for (const m of dec.push(c)) got.push(m as Msg);
    });
    handle = createAgentLink({
      connect: () => stream,
      clock,
      clientInstanceId: "11111111-1111-4111-8111-111111111111",
      clientBuildHash: async () => CLIENT_HASH,
      clientProcessId: 42,
      log: () => {},
    })(ctx, {
      ready: () => {
        calls.push("ready");
        handle?.close();
      },
      offline: (r: string) => calls.push(`offline:${r}`),
      incompatible: (r: string) => calls.push(`incompatible:${r}`),
    });
    await tick();
    fromAgent.write(
      encodeFrame({
        requestId: got[0]!.requestId,
        ok: true,
        result: { ...t.ack(), nonce: got[0]!.payload.nonce },
      }),
    );
    await tick();
    await clock.advance(60_000);
    expect(calls).toEqual(["ready"]);
    expect(clock.timers.size).toBe(0);
    expect(got.length).toBe(1);
    t.handle.close();
  });

  it("offline HELLO_TIMEOUT after 10 s", async () => {
    const t = setup();
    await tick();
    await t.clock.advance(9_999);
    expect(t.calls).toEqual([]);
    await t.clock.advance(1);
    expect(t.calls).toEqual(["offline:HELLO_TIMEOUT"]);
  });

  it("offline PIPE_CLOSED when the stream closes before the reply", async () => {
    const t = setup();
    await tick();
    t.stream.destroy();
    await tick();
    expect(t.calls).toEqual(["offline:PIPE_CLOSED"]);
  });

  it("offline PIPE_CLOSED when connect throws", () => {
    const t = setup({ connectThrows: true });
    expect(t.calls).toEqual(["offline:PIPE_CLOSED"]);
    t.handle.close();
  });

  it("pings at +30 s and keeps state on success", async () => {
    const t = await ready();
    await t.clock.advance(29_999);
    expect(t.received).toHaveLength(1);
    await t.clock.advance(1);
    expect(t.received).toHaveLength(2);
    expect(t.received[1]).toMatchObject({ method: "agent.ping", payload: {} });
    t.send(t.okReply({}));
    await tick();
    await t.clock.advance(30_000);
    expect(t.received).toHaveLength(3);
    expect(t.calls).toEqual(["ready"]);
  });

  it("never overlaps pings while one is unanswered", async () => {
    const t = await ready();
    await t.clock.advance(30_000);
    await t.clock.advance(4_000);
    expect(t.received.filter((m) => m.method === "agent.ping")).toHaveLength(1);
  });

  it("offline PING_FAILED when no ping reply within 5 s", async () => {
    const t = await ready();
    await t.clock.advance(30_000);
    await t.clock.advance(5_000);
    expect(t.calls).toEqual(["ready", "offline:PING_FAILED"]);
  });

  it("offline PING_FAILED on a ping error reply, even if retryable", async () => {
    const t = await ready();
    await t.clock.advance(30_000);
    t.send(t.errReply("BACKPRESSURE", true));
    await tick();
    expect(t.calls).toEqual(["ready", "offline:PING_FAILED"]);
  });

  it("offline PIPE_CLOSED when the socket closes while ready", async () => {
    const t = await ready();
    t.stream.destroy();
    await tick();
    expect(t.calls).toEqual(["ready", "offline:PIPE_CLOSED"]);
  });

  it("close() during pending hello reports nothing and leaves no timers", async () => {
    const t = setup();
    await tick();
    t.handle.close();
    t.handle.close();
    await tick();
    expect(t.calls).toEqual([]);
    expect(t.clock.timers.size).toBe(0);
  });

  it("close() during pending ping reports nothing and leaves no timers", async () => {
    const t = await ready();
    await t.clock.advance(30_000);
    t.handle.close();
    await tick();
    expect(t.calls).toEqual(["ready"]);
    expect(t.clock.timers.size).toBe(0);
  });

  it("ignores events after the first outcome", async () => {
    const t = setup();
    await tick();
    t.send(t.errReply("PEER_MISMATCH"));
    await tick();
    t.send(t.okReply(t.ack()));
    t.stream.destroy();
    await tick();
    expect(t.calls).toEqual(["incompatible:PEER_MISMATCH"]);
  });

  it("never logs the nonce, hashes or pipe path", async () => {
    const t = setup();
    await tick();
    const nonce = t.received[0]!.payload.nonce as string;
    t.send(t.okReply(t.ack({ agentBuildHash: "c".repeat(64) })));
    await tick();
    const text = t.logs.join("\n");
    for (const s of [nonce, AGENT_HASH, CLIENT_HASH, "c".repeat(64), PIPE, "mach-bim-agent"]) {
      expect(text).not.toContain(s);
    }
    const c = setup({ connectThrows: true });
    expect(c.logs.join("\n")).not.toContain("mach-bim-agent");
  });

  describe("local channel", () => {
    const NONCE = "SENTINEL-NONCE-0123456789";
    const HS = {
      workerBuildHash: "d".repeat(64),
      expectedAdapterBuildHash: "e".repeat(64),
      adapterContractVersion: "2.1",
      nonce: NONCE,
      projectId: "00000000-0000-4000-8000-000000000101",
    };
    const CTX_REQ = { projectId: "00000000-0000-4000-8000-000000000007" };
    const RESULT = {
      contractVersion: "2.1",
      deviceId: "00000000-0000-4000-8000-000000000011",
      state: "NO_REVIT",
      contexts: [],
      capabilities: [],
      checkedAt: "2026-10-14T10:00:00Z",
      workerBuildHash: "d".repeat(64),
      expectedAdapterBuildHash: "e".repeat(64),
      adapterBuildHash: null,
      adapterContractVersion: "2.1",
      processId: null,
    };
    const ALL = [...BOTH, ...LOCALS];

    describe("local.listOpenDocuments", () => {
      const DOCS = {
        deviceId: "00000000-0000-4000-8000-000000000011",
        items: [
          {
            sessionId: "00000000-0000-4000-8000-000000000021",
            revitMajor: 2025,
            documentKey: "SENTINEL-KEY",
            identityKind: "STANDALONE",
            displayName: "SENTINEL-TITLE",
            epoch: 3,
            active: true,
          },
        ],
      };
      const ask = async (reply: unknown) => {
        const t = await ready(ALL);
        const p = t.locals[0]!.request("local.listOpenDocuments", {});
        await tick();
        t.send(t.okReply(reply));
        return { t, out: await p };
      };

      it("passes a valid result through unchanged and logs no values", async () => {
        const { t, out } = await ask(DOCS);
        expect(out).toEqual({ kind: "OK", result: DOCS });
        expect(t.received[1]).toMatchObject({ method: "local.listOpenDocuments", payload: {} });
        expect(t.logs.join("\n")).toContain("agent.link local local.listOpenDocuments OK");
        expect(t.logs.join("\n")).not.toContain("SENTINEL");
      });

      it.each([
        ["an extra key", { ...DOCS, extra: 1 }],
        ["a non-uuid deviceId", { ...DOCS, deviceId: "nope" }],
        ["a context-result", RESULT],
      ])("fails the link on %s", async (_n, bad) => {
        const { t, out } = await ask(bad);
        expect(out).toEqual({ kind: "PROTOCOL_VIOLATION" });
        await tick();
        expect(t.calls).toEqual(["ready", "incompatible:PROTOCOL_VIOLATION"]);
      });

      it("rejects a non-empty payload without sending, and is UNSUPPORTED without the capability", async () => {
        const t = await ready(ALL);
        await expect(t.locals[0]!.request("local.listOpenDocuments", { x: 1 })).resolves.toEqual({ kind: "UNAVAILABLE" });
        expect(t.received).toHaveLength(1);
        const u = await ready([...BOTH, "local.localHandshake"]);
        await expect(u.locals[0]!.request("local.listOpenDocuments", {})).resolves.toEqual({ kind: "UNSUPPORTED" });
      });
    });

    describe("snapshot methods", () => {
      const PID = "00000000-0000-4000-8000-000000000101";
      const SID = "00000000-0000-4000-8000-000000000303";
      const START = {
        path: { projectId: PID },
        header: { "Idempotency-Key": SID },
        body: {
          expectedContext: { bindingId: SID, sessionId: SID, documentKey: "SENTINEL-KEY", epoch: 1, revitBuild: "25.0" },
          scope: { kind: "ALL_MODEL", elementRefs: [], includeLinks: false, scopeHash: "a".repeat(64) },
          fields: ["builtin:ALL_MODEL_MARK"],
        },
      };
      const PAGE_REQ = { path: { projectId: PID, snapshotId: SID }, query: { cursor: "SENTINEL-CURSOR" } };
      const PAGE = {
        snapshotId: SID,
        state: "COMPLETE",
        epochStart: 1,
        epochEnd: 1,
        scopeHash: "a".repeat(64),
        nextCursor: null,
        elements: [],
        coverage: { expected: 0, read: 0, unsupported: 0, failed: 0 },
      };
      const { coverage: _omit, ...NO_COVERAGE } = PAGE;
      const CASES = [
        ["local.startSnapshot", START],
        ["local.getSnapshotPage", PAGE_REQ],
      ] as const;

      it.each(CASES)("%s passes a valid snapshot-page through and logs no values", async (method, req) => {
        const t = await ready(ALL);
        const p = t.locals[0]!.request(method, req);
        await tick();
        t.send(t.okReply(PAGE));
        await expect(p).resolves.toEqual({ kind: "OK", result: PAGE });
        expect(t.received[1]).toMatchObject({ method, payload: req });
        expect(t.logs.join("\n")).toContain(`agent.link local ${method} OK`);
        expect(t.logs.join("\n")).not.toContain("SENTINEL");
      });

      it.each(CASES.flatMap(([m, r]) => [
        [m, r, "a missing coverage", NO_COVERAGE],
        [m, r, "an extra member", { ...PAGE, extra: 1 }],
      ] as const))("%s fails the link on %s", async (method, req, _n, bad) => {
        const t = await ready(ALL);
        const p = t.locals[0]!.request(method, req);
        await tick();
        t.send(t.okReply(bad));
        await expect(p).resolves.toEqual({ kind: "PROTOCOL_VIOLATION" });
        await tick();
        expect(t.calls).toEqual(["ready", "incompatible:PROTOCOL_VIOLATION"]);
      });

      it.each(CASES)("%s is UNSUPPORTED and sends nothing without the capability", async (method, req) => {
        const t = await ready([...BOTH, "local.localHandshake"]);
        await expect(t.locals[0]!.request(method, req)).resolves.toEqual({ kind: "UNSUPPORTED" });
        expect(t.received).toHaveLength(1);
      });

      it("rejects malformed requests without sending", async () => {
        const t = await ready(ALL);
        await expect(t.locals[0]!.request("local.startSnapshot", { ...START, body: {} })).resolves.toEqual({ kind: "UNAVAILABLE" });
        await expect(t.locals[0]!.request("local.getSnapshotPage", { path: { projectId: PID } })).resolves.toEqual({ kind: "UNAVAILABLE" });
        expect(t.received).toHaveLength(1);
      });

      it("accepts getSnapshotPage without a query", async () => {
        const t = await ready(ALL);
        const p = t.locals[0]!.request("local.getSnapshotPage", { path: PAGE_REQ.path });
        await tick();
        t.send(t.okReply(PAGE));
        await expect(p).resolves.toMatchObject({ kind: "OK" });
      });
    });

    describe("viewpoint capture", () => {
      const PID = "00000000-0000-4000-8000-000000000101";
      const VID = "00000000-0000-4000-8000-0000000000d1";
      const example = (name: string) => JSON.parse(readFileSync(new URL(`../../../../docs/prd/contracts/examples/${name}.json`, import.meta.url), "utf8"));
      const CAPTURE = { path: { projectId: PID }, header: { "Idempotency-Key": VID }, body: example("capture-request") };
      const VIEWPOINT = example("viewpoint");
      const READ = { projectId: PID, viewpointId: VID, offset: 0 };

      it("passes a valid viewpoint through", async () => {
        const t = await ready(ALL);
        const p = t.locals[0]!.request("local.captureViewpoint", CAPTURE);
        await tick();
        t.send(t.okReply(VIEWPOINT));
        await expect(p).resolves.toEqual({ kind: "OK", result: VIEWPOINT });
        expect(t.received[1]).toMatchObject({ method: "local.captureViewpoint", payload: CAPTURE });
      });

      it("fails the link on an invalid viewpoint result", async () => {
        const t = await ready(ALL);
        const p = t.locals[0]!.request("local.captureViewpoint", CAPTURE);
        await tick();
        t.send(t.okReply({ ...VIEWPOINT, extra: 1 }));
        await expect(p).resolves.toEqual({ kind: "PROTOCOL_VIOLATION" });
      });

      it("passes a valid image chunk through and rejects an invalid one", async () => {
        const chunk = example("agent-viewpoint-image-chunk");
        const t = await ready(ALL);
        const p = t.locals[0]!.request("agent.readViewpointImage", { ...READ });
        await tick();
        t.send(t.okReply(chunk));
        await expect(p).resolves.toEqual({ kind: "OK", result: chunk });
        const q = t.locals[0]!.request("agent.readViewpointImage", { ...READ });
        await tick();
        t.send(t.okReply({ ...chunk, dataBase64: 5 }));
        await expect(q).resolves.toEqual({ kind: "PROTOCOL_VIOLATION" });
      });

      it.each([
        ["local.captureViewpoint", CAPTURE],
        ["agent.readViewpointImage", READ],
      ] as const)("%s is UNSUPPORTED and sends nothing without the capability", async (method, req) => {
        const t = await ready([...BOTH, "local.localHandshake"]);
        await expect(t.locals[0]!.request(method, req)).resolves.toEqual({ kind: "UNSUPPORTED" });
        expect(t.received).toHaveLength(1);
      });

      it.each([
        ["an extra key", { ...CAPTURE, extra: 1 }],
        ["an extra path key", { ...CAPTURE, path: { projectId: PID, x: 1 } }],
        ["a missing header", { path: CAPTURE.path, body: CAPTURE.body }],
        ["a body failing capture-request", { ...CAPTURE, body: {} }],
      ])("rejects %s before sending", async (_n, req) => {
        const t = await ready(ALL);
        await expect(t.locals[0]!.request("local.captureViewpoint", req)).resolves.toEqual({ kind: "UNAVAILABLE" });
        await expect(t.locals[0]!.request("agent.readViewpointImage", { ...READ, viewpointId: "nope" })).resolves.toEqual({ kind: "UNAVAILABLE" });
        expect(t.received).toHaveLength(1);
      });

      it("keeps the capture pending at 5 s and fails with DEADLINE_EXCEEDED after 25 s", async () => {
        const t = await ready(ALL);
        const p = t.locals[0]!.request("local.captureViewpoint", CAPTURE);
        let settled = false;
        void p.then(() => (settled = true));
        await tick();
        await t.clock.advance(5_000);
        expect(settled).toBe(false);
        await t.clock.advance(19_999);
        expect(settled).toBe(false);
        await t.clock.advance(1);
        await expect(p).resolves.toEqual({ kind: "AGENT_ERROR", code: "DEADLINE_EXCEEDED" });
      });

      it("keeps the 5 s deadline for an image chunk read", async () => {
        const t = await ready(ALL);
        const p = t.locals[0]!.request("agent.readViewpointImage", { ...READ });
        await tick();
        await t.clock.advance(5_000);
        await expect(p).resolves.toEqual({ kind: "AGENT_ERROR", code: "DEADLINE_EXCEEDED" });
      });
    });

    describe("viewpoint focus", () => {
      const PID = "00000000-0000-4000-8000-000000000101";
      const KEYV = "00000000-0000-4000-8000-0000000000d1";
      const example = (name: string) => JSON.parse(readFileSync(new URL(`../../../../docs/prd/contracts/examples/${name}.json`, import.meta.url), "utf8"));
      const FOCUS = { path: { projectId: PID }, header: { "Idempotency-Key": KEYV }, body: example("focus-request") };
      const RESULT = example("focus-result");

      it("passes a valid focus result through", async () => {
        const t = await ready(ALL);
        const p = t.locals[0]!.request("local.focusViewpoint", FOCUS);
        await tick();
        t.send(t.okReply(RESULT));
        await expect(p).resolves.toEqual({ kind: "OK", result: RESULT });
        expect(t.received[1]).toMatchObject({ method: "local.focusViewpoint", payload: FOCUS });
      });

      it("fails the link on an invalid focus result", async () => {
        const t = await ready(ALL);
        const p = t.locals[0]!.request("local.focusViewpoint", FOCUS);
        await tick();
        t.send(t.okReply({ ...RESULT, extra: 1 }));
        await expect(p).resolves.toEqual({ kind: "PROTOCOL_VIOLATION" });
      });

      it("is UNSUPPORTED and sends nothing without the capability", async () => {
        const t = await ready([...BOTH, "local.localHandshake"]);
        await expect(t.locals[0]!.request("local.focusViewpoint", FOCUS)).resolves.toEqual({ kind: "UNSUPPORTED" });
        expect(t.received).toHaveLength(1);
      });

      it.each([
        ["an extra key", { ...FOCUS, extra: 1 }],
        ["a missing header", { path: FOCUS.path, body: FOCUS.body }],
        ["a body failing focus-request", { ...FOCUS, body: {} }],
      ])("rejects %s before sending", async (_n, req) => {
        const t = await ready(ALL);
        await expect(t.locals[0]!.request("local.focusViewpoint", req)).resolves.toEqual({ kind: "UNAVAILABLE" });
        expect(t.received).toHaveLength(1);
      });

      it("keeps the focus pending until 25 s, then DEADLINE_EXCEEDED", async () => {
        const t = await ready(ALL);
        const p = t.locals[0]!.request("local.focusViewpoint", FOCUS);
        let settled = false;
        void p.then(() => (settled = true));
        await tick();
        await t.clock.advance(24_999);
        expect(settled).toBe(false);
        await t.clock.advance(1);
        await expect(p).resolves.toEqual({ kind: "AGENT_ERROR", code: "DEADLINE_EXCEEDED" });
      });
    });

    describe("agent.focusTarget", () => {
      const example = (name: string) => JSON.parse(readFileSync(new URL(`../../../../docs/prd/contracts/examples/${name}.json`, import.meta.url), "utf8"));
      const REQ = example("agent-focus-target");
      const RESULT = example("focus-result");

      it("passes a valid focus result through", async () => {
        const t = await ready(ALL);
        const p = t.locals[0]!.request("agent.focusTarget", REQ);
        await tick();
        t.send(t.okReply(RESULT));
        await expect(p).resolves.toEqual({ kind: "OK", result: RESULT });
        expect(t.received[1]).toMatchObject({ method: "agent.focusTarget", payload: REQ });
      });

      it("fails the link on an invalid focus result", async () => {
        const t = await ready(ALL);
        const p = t.locals[0]!.request("agent.focusTarget", REQ);
        await tick();
        t.send(t.okReply({ ...RESULT, extra: 1 }));
        await expect(p).resolves.toEqual({ kind: "PROTOCOL_VIOLATION" });
      });

      it("is UNSUPPORTED and sends nothing without the capability", async () => {
        const t = await ready([...BOTH, "local.localHandshake"]);
        await expect(t.locals[0]!.request("agent.focusTarget", REQ)).resolves.toEqual({ kind: "UNSUPPORTED" });
        expect(t.received).toHaveLength(1);
      });

      it.each([
        ["an extra key", { ...REQ, extra: 1 }],
        ["a missing idempotencyKey", { ...REQ, idempotencyKey: undefined }],
        ["a missing target", { ...REQ, target: undefined }],
      ])("rejects %s before sending", async (_n, req) => {
        const t = await ready(ALL);
        await expect(t.locals[0]!.request("agent.focusTarget", req)).resolves.toEqual({ kind: "UNAVAILABLE" });
        expect(t.received).toHaveLength(1);
      });

      it("keeps the focus pending until FOCUS_DEADLINE_MS, then DEADLINE_EXCEEDED", async () => {
        const t = await ready(ALL);
        const p = t.locals[0]!.request("agent.focusTarget", REQ);
        let settled = false;
        void p.then(() => (settled = true));
        await tick();
        await t.clock.advance(24_999);
        expect(settled).toBe(false);
        await t.clock.advance(1);
        await expect(p).resolves.toEqual({ kind: "AGENT_ERROR", code: "DEADLINE_EXCEEDED" });
      });
    });

    it("is UNSUPPORTED without sending when the ack omits the capability", async () => {
      const t = await ready([...BOTH, "local.localHandshake"]);
      await expect(t.locals[0]!.request("local.localContext", CTX_REQ)).resolves.toEqual({ kind: "UNSUPPORTED" });
      expect(t.received).toHaveLength(1);
    });

    // The channel is only handed out by onReady, so "before the ack" is unreachable by construction.
    it("is UNAVAILABLE after close without sending", async () => {
      const t = await ready(ALL);
      t.handle.close();
      await expect(t.locals[0]!.request("local.localContext", CTX_REQ)).resolves.toEqual({ kind: "UNAVAILABLE" });
      expect(t.received).toHaveLength(1);
    });

    it("is UNAVAILABLE without sending for an invalid payload", async () => {
      const t = await ready(ALL);
      await expect(t.locals[0]!.request("local.localContext", { projectId: "no" })).resolves.toEqual({
        kind: "UNAVAILABLE",
      });
      expect(t.received).toHaveLength(1);
    });

    it("sends exactly {method,payload} with a 5000 ms deadline and returns OK", async () => {
      const t = await ready(ALL);
      const p = t.locals[0]!.request("local.localHandshake", HS);
      await tick();
      expect(t.received[1]).toMatchObject({ method: "local.localHandshake", payload: HS });
      expect(Object.keys(t.received[1]!).sort()).toEqual(["method", "payload", "requestId"]);
      t.send(t.okReply(RESULT));
      await expect(p).resolves.toEqual({ kind: "OK", result: RESULT });
      const joined = t.logs.join("\n");
      expect(joined).toContain("agent.link local local.localHandshake OK");
      expect(joined).not.toContain(NONCE);
      expect(joined).not.toContain(HS.workerBuildHash);
      expect(joined).not.toContain(HS.projectId);
    });

    it("maps an agent error reply and a client deadline to AGENT_ERROR", async () => {
      const t = await ready(ALL);
      const p = t.locals[0]!.request("local.localContext", CTX_REQ);
      await tick();
      t.send(t.errReply("LOCAL_HANDSHAKE_REQUIRED"));
      await expect(p).resolves.toEqual({ kind: "AGENT_ERROR", code: "LOCAL_HANDSHAKE_REQUIRED" });
      expect(t.logs).toContain("agent.link local local.localContext AGENT_ERROR LOCAL_HANDSHAKE_REQUIRED");
      const q = t.locals[0]!.request("local.localContext", CTX_REQ);
      let settled = false;
      void q.then(() => (settled = true));
      await tick();
      await t.clock.advance(4_999);
      expect(settled).toBe(false);
      await t.clock.advance(1);
      await expect(q).resolves.toEqual({ kind: "AGENT_ERROR", code: "DEADLINE_EXCEEDED" });
      expect(t.calls).toEqual(["ready"]);
    });

    it("fails the link on a malformed reply envelope", async () => {
      const t = await ready(ALL);
      const p = t.locals[0]!.request("local.localHandshake", HS);
      await tick();
      // Without the envelope check this would surface as AGENT_ERROR, not a violation.
      t.send({ requestId: t.received[1]!.requestId, ok: false, error: { code: 5 } });
      await expect(p).resolves.toEqual({ kind: "PROTOCOL_VIOLATION" });
      await tick();
      expect(t.calls).toEqual(["ready", "incompatible:PROTOCOL_VIOLATION"]);
      expect(t.closed()).toBe(1);
      expect(t.logs.join("\n")).not.toContain(NONCE);
    });

    it("fails the link on a result lacking deviceId", async () => {
      const t = await ready(ALL);
      const { deviceId: _d, ...bad } = RESULT;
      const p = t.locals[0]!.request("local.localContext", CTX_REQ);
      await tick();
      t.send(t.okReply(bad));
      await expect(p).resolves.toEqual({ kind: "PROTOCOL_VIOLATION" });
      await tick();
      expect(t.calls).toEqual(["ready", "incompatible:PROTOCOL_VIOLATION"]);
      expect(t.closed()).toBe(1);
    });

    it("resolves UNAVAILABLE for a reply delivered after close, with no second report", async () => {
      const t = await ready(ALL);
      const p = t.locals[0]!.request("local.localContext", CTX_REQ);
      await tick();
      const reply = t.okReply(RESULT);
      t.handle.close();
      t.send(reply);
      await expect(p).resolves.toEqual({ kind: "UNAVAILABLE" });
      await tick();
      expect(t.calls).toEqual(["ready"]);
    });
  });

  describe("device credential channel", () => {
    it("set sends one request and resolves OK on an ok reply", async () => {
      const t = await ready(BOTH);
      expect(t.channels).toHaveLength(1);
      const p = t.channels[0]!.set(CRED);
      await tick();
      expect(t.received).toHaveLength(2);
      expect(t.received[1]).toMatchObject({ method: "agent.setDeviceCredential", payload: CRED });
      t.send(t.okReply({}));
      await expect(p).resolves.toBe("OK");
      expect(t.logs.join("\n")).not.toContain(CRED.token);
    });

    it("clear sends an empty payload and resolves OK", async () => {
      const t = await ready(BOTH);
      const p = t.channels[0]!.clear();
      await tick();
      expect(t.received[1]).toMatchObject({ method: "agent.clearDeviceCredential", payload: {} });
      t.send(t.okReply({}));
      await expect(p).resolves.toBe("OK");
    });

    it("is UNSUPPORTED without sending when the ack lacks the capabilities", async () => {
      const t = await ready();
      await expect(t.channels[0]!.set(CRED)).resolves.toBe("UNSUPPORTED");
      await expect(t.channels[0]!.clear()).resolves.toBe("UNSUPPORTED");
      expect(t.received).toHaveLength(1);
      expect(t.logs.filter((l) => l === "agent.link credential UNSUPPORTED")).toHaveLength(2);
    });

    it("an error reply resolves FAILED, keeps the link ready and the ping going", async () => {
      const t = await ready(BOTH);
      const p = t.channels[0]!.set(CRED);
      await tick();
      t.send(t.errReply("INTERNAL"));
      await expect(p).resolves.toBe("FAILED");
      expect(t.logs).toContain("agent.link credential FAILED INTERNAL");
      expect(t.calls).toEqual(["ready"]);
      await t.clock.advance(30_000);
      expect(t.received.at(-1)?.method).toBe("agent.ping");
      expect(t.logs.join("\n")).not.toContain(CRED.token);
    });

    it("a timeout resolves FAILED without tearing down the link", async () => {
      const t = await ready(BOTH);
      const p = t.channels[0]!.set(CRED);
      await tick();
      await t.clock.advance(5_000);
      await expect(p).resolves.toBe("FAILED");
      expect(t.logs).toContain("agent.link credential FAILED DEADLINE_EXCEEDED");
      expect(t.calls).toEqual(["ready"]);
      expect(t.logs.join("\n")).not.toContain(CRED.token);
    });

    it.each([
      ["malformed envelope", { ok: "yes" }],
      ["nonempty result", { ok: true, result: { token: CRED.token } }],
      ["null result", { ok: true, result: null }],
    ])("ends the link as incompatible for a credential %s", async (_name, reply) => {
      const t = await ready(BOTH);
      const pending = t.channels[0]!.set(CRED);
      await tick();
      t.send({ requestId: t.received[1]!.requestId, ...reply });
      await expect(pending).resolves.toBe("FAILED");
      await tick();
      expect(t.calls).toEqual(["ready", "incompatible:PROTOCOL_VIOLATION"]);
      expect(t.closed()).toBe(1);
      expect(t.clock.timers.size).toBe(0);
      expect(t.logs.join("\n")).not.toContain(CRED.token);
    });

    it("does not mistake an error with an empty code for success", async () => {
      const t = await ready(BOTH);
      const pending = t.channels[0]!.clear();
      await tick();
      t.send(t.errReply(""));
      await expect(pending).resolves.toBe("FAILED");
      expect(t.calls).toEqual(["ready"]);
    });

    it("still reports offline when onClosed throws", async () => {
      const t = setup({ onClosed: () => { throw new Error(CRED.token); } });
      await tick();
      t.send(t.okReply(t.ack({ capabilities: BOTH })));
      await tick();
      await t.clock.advance(35_000);
      expect(t.calls).toEqual(["ready", "offline:PING_FAILED"]);
      expect(t.closed()).toBe(1);
      expect(t.clock.timers.size).toBe(0);
      expect(t.logs.join("\n")).not.toContain(CRED.token);
    });

    it.each([
      ["long token", { ...CRED, token: "t".repeat(4097) }],
      ["bad deviceId", { ...CRED, deviceId: "nope" }],
    ])("rejects %s without writing", async (_n, cred) => {
      const t = await ready(BOTH);
      await expect(t.channels[0]!.set(cred)).resolves.toBe("FAILED");
      expect(t.received).toHaveLength(1);
    });

    it("resolves FAILED after close() and ignores a late reply", async () => {
      const t = await ready(BOTH);
      const pending = t.channels[0]!.set(CRED);
      await tick();
      t.handle.close();
      t.stream.emit("data", encodeFrame(t.okReply({})));
      await expect(pending).resolves.toBe("FAILED");
      const n = t.received.length;
      await expect(t.channels[0]!.clear()).resolves.toBe("FAILED");
      expect(t.received).toHaveLength(n);
    });

    it("onClosed fires once for a ready link, never for one that never got ready", async () => {
      const t = await ready();
      t.handle.close();
      t.handle.close();
      t.stream.destroy();
      await tick();
      expect(t.closed()).toBe(1);

      const o = await ready();
      o.stream.destroy();
      await tick();
      o.handle.close();
      expect(o.closed()).toBe(1);

      const n = setup();
      await tick();
      n.send(n.errReply("PEER_MISMATCH"));
      await tick();
      n.handle.close();
      expect(n.closed()).toBe(0);
      expect(n.channels).toHaveLength(0);
    });
  });

  describe("project bindings channel", () => {
    const CAP = "agent.setProjectBindings";
    const PB = {
      projectId: "00000000-0000-4000-8000-0000000000a1",
      bindings: [
        { bindingId: "00000000-0000-4000-8000-0000000000b1", identityKind: "CENTRAL", documentKey: "SECRET-DOC-KEY" },
      ],
    };

    it("requests the capability in the hello", async () => {
      const t = await ready();
      expect((t.received[0]!.payload as { requestedCapabilities: string[] }).requestedCapabilities).toContain(CAP);
    });

    it("is UNSUPPORTED without writing when not granted", async () => {
      const t = await ready();
      await expect(t.bindingChannels[0]!.setProjectBindings(PB)).resolves.toBe("UNSUPPORTED");
      expect(t.received).toHaveLength(1);
    });

    it("sends the payload unchanged and resolves OK on {}", async () => {
      const t = await ready([CAP]);
      const p = t.bindingChannels[0]!.setProjectBindings(PB);
      await tick();
      expect(t.received[1]).toMatchObject({ method: CAP, payload: PB });
      t.send(t.okReply({}));
      await expect(p).resolves.toBe("OK");
      expect(t.logs.join("\n")).not.toContain("SECRET-DOC-KEY");
      expect(t.logs.join("\n")).not.toContain(PB.bindings[0]!.bindingId);
    });

    it("maps an agent error reply to FAILED with its code", async () => {
      const t = await ready([CAP]);
      const p = t.bindingChannels[0]!.setProjectBindings(PB);
      await tick();
      t.send(t.errReply("INVALID_REQUEST"));
      await expect(p).resolves.toEqual({ kind: "FAILED", code: "INVALID_REQUEST" });
      expect(t.logs).toContain("agent.link bindings FAILED INVALID_REQUEST");
      expect(t.calls).toEqual(["ready"]);
    });

    it("maps a timeout to FAILED DEADLINE_EXCEEDED", async () => {
      const t = await ready([CAP]);
      const p = t.bindingChannels[0]!.setProjectBindings(PB);
      await tick();
      await t.clock.advance(5_000);
      await expect(p).resolves.toEqual({ kind: "FAILED", code: "DEADLINE_EXCEEDED" });
      expect(t.calls).toEqual(["ready"]);
    });

    it("fails the link on a non-empty success result", async () => {
      const t = await ready([CAP]);
      const p = t.bindingChannels[0]!.setProjectBindings(PB);
      await tick();
      t.send(t.okReply({ x: 1 }));
      await expect(p).resolves.toEqual({ kind: "FAILED", code: "REPLY_INVALID" });
      await tick();
      expect(t.calls).toEqual(["ready", "incompatible:PROTOCOL_VIOLATION"]);
    });

    it("ignores a late reply after close()", async () => {
      const t = await ready([CAP]);
      const p = t.bindingChannels[0]!.setProjectBindings(PB);
      await tick();
      t.handle.close();
      t.stream.emit("data", encodeFrame(t.okReply({})));
      await expect(p).resolves.not.toBe("OK");
      await expect(t.bindingChannels[0]!.setProjectBindings(PB)).resolves.toBe("UNSUPPORTED");
    });

    it.each([
      ["non-uuid projectId", { ...PB, projectId: "nope" }],
      [
        "1001 items",
        {
          ...PB,
          bindings: Array.from({ length: 1001 }, (_, i) => ({
            bindingId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
            identityKind: "CENTRAL",
            documentKey: "SECRET-DOC-KEY",
          })),
        },
      ],
      ["uppercase projectId", { ...PB, projectId: PB.projectId.toUpperCase() }],
      ["uppercase bindingId", { ...PB, bindings: [{ ...PB.bindings[0]!, bindingId: PB.bindings[0]!.bindingId.toUpperCase() }] }],
    ])("rejects %s before sending", async (_n, payload) => {
      const t = await ready([CAP]);
      await expect(t.bindingChannels[0]!.setProjectBindings(payload)).resolves.toEqual({
        kind: "FAILED",
        code: "INVALID_PAYLOAD",
      });
      expect(t.received).toHaveLength(1);
      const logs = t.logs.join("\n");
      expect(logs).not.toContain("SECRET-DOC-KEY");
      expect(logs.toLowerCase()).not.toContain(PB.bindings[0]!.bindingId);
    });
  });
});
