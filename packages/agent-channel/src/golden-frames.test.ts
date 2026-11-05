import { readFileSync } from "node:fs";
import { Duplex, PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { validate } from "@mach-bim/contracts";
import { AgentChannelClient, FrameDecoder, FrameError, encodeFrame, verifyHelloAck } from "./index.js";
import type { AgentProjectBindings, HelloMessage } from "./index.js";

const contracts = fileURLToPath(new URL("../../../docs/prd/contracts/", import.meta.url));

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(contracts + path, "utf8"));
}

interface Fixture {
  description: string;
  hex: string;
  json?: unknown;
  expectError?: string;
}

const names = [
  "hello-request",
  "hello-ack-reply",
  "error-reply",
  "notification",
  "oversize-header",
  "set-device-credential-request",
  "set-device-credential-reply",
  "set-project-bindings-request",
  "set-project-bindings-reply",
  "take-work-request",
  "take-work-reply",
  "snapshot-chunk-request",
  "snapshot-chunk-reply",
  "work-available-notification",
] as const;

function fixture(name: (typeof names)[number]): Fixture {
  return readJson(`examples/agent-channel/${name}.frame.json`) as Fixture;
}

const hello = readJson("examples/agent-channel-hello.json") as HelloMessage;
const tick = () => new Promise<void>((r) => setImmediate(r));

describe("golden frames", () => {
  for (const name of names) {
    const f = fixture(name);
    if (f.json === undefined) continue;
    it(`${name}: encodeFrame matches hex and decoder round-trips`, () => {
      const bytes = Buffer.from(f.hex, "hex");
      expect(encodeFrame(f.json).equals(bytes)).toBe(true);
      expect(bytes.readUInt32LE(0)).toBe(bytes.length - 4);
      expect(new FrameDecoder().push(bytes)).toEqual([f.json]);
    });
  }

  it("oversize-header makes the decoder throw FRAME_TOO_LARGE", () => {
    const f = fixture("oversize-header");
    expect(f.json).toBeUndefined();
    expect(f.expectError).toBe("FRAME_TOO_LARGE");
    const decoder = new FrameDecoder();
    try {
      decoder.push(Buffer.from(f.hex, "hex"));
      expect.unreachable("decoder should throw");
    } catch (e) {
      expect(e).toBeInstanceOf(FrameError);
      expect((e as FrameError).code).toBe("FRAME_TOO_LARGE");
    }
  });

  it("client writes hello-request bytes and accepts hello-ack-reply", async () => {
    const toAgent = new PassThrough();
    const fromAgent = new PassThrough();
    const stream = Duplex.from({ readable: fromAgent, writable: toAgent });
    const written: Buffer[] = [];
    toAgent.on("data", (c: Buffer) => written.push(c));
    const client = new AgentChannelClient(stream);

    const pending = client.request({ method: "channel.hello", payload: hello }, 1000);
    await tick();
    expect(Buffer.concat(written).toString("hex")).toBe(fixture("hello-request").hex);

    fromAgent.write(Buffer.from(fixture("hello-ack-reply").hex, "hex"));
    const { requestId, reply } = await pending;
    expect(requestId).toBe(1);
    expect(reply).toEqual(fixture("hello-ack-reply").json);
    const verdict = verifyHelloAck(hello, (reply as { result: unknown }).result);
    expect(verdict.ok).toBe(true);
    client.close();
  });
});

describe("agent-channel request/reply schemas", () => {
  const request = readJson("examples/agent-channel-request.json") as Record<string, unknown>;
  const reply = readJson("examples/agent-channel-reply.json") as Record<string, unknown>;
  const errorReply = fixture("error-reply").json as Record<string, unknown>;

  it("accepts the examples and the error fixture", () => {
    expect(validate("agent-channel-request", request).ok).toBe(true);
    expect(validate("agent-channel-reply", reply).ok).toBe(true);
    expect(validate("agent-channel-reply", errorReply).ok).toBe(true);
  });

  it.each([
    ["requestId 0", { requestId: 0 }],
    ["requestId 1.5", { requestId: 1.5 }],
    ["requestId above MAX_SAFE_INTEGER", { requestId: 9007199254740992 }],
    ["method hello", { method: "hello" }],
    ["method Channel.hello", { method: "Channel.hello" }],
    ["201-char method", { method: `a.${"b".repeat(199)}` }],
    ["extra property", { extra: true }],
  ])("request rejects %s", (_label, patch) => {
    expect(validate("agent-channel-request", { ...request, ...patch }).ok).toBe(false);
  });

  it("request accepts a 200-char method", () => {
    const method = `a.${"b".repeat(198)}`;
    expect(validate("agent-channel-request", { ...request, method }).ok).toBe(true);
  });

  it("reply rejects mixed or incomplete branches", () => {
    const error = errorReply.error as Record<string, unknown>;
    const { correlationId: _drop, ...noCorrelation } = error;
    expect(validate("agent-channel-reply", { ...reply, error }).ok).toBe(false);
    expect(validate("agent-channel-reply", { ...errorReply, result: {} }).ok).toBe(false);
    expect(validate("agent-channel-reply", { ...errorReply, error: noCorrelation }).ok).toBe(false);
  });
});

describe("device credential schemas and frames", () => {
  const set = readJson("examples/agent-device-credential-set.json") as Record<string, unknown>;
  const setFrame = fixture("set-device-credential-request").json as { payload: unknown };
  const replyFrame = fixture("set-device-credential-reply").json as { result: unknown };

  it("accepts the examples and the golden frame payloads", () => {
    expect(validate("agent-device-credential-set", set).ok).toBe(true);
    expect(validate("agent-device-credential-set", setFrame.payload).ok).toBe(true);
    expect(validate("agent-device-credential-clear", {}).ok).toBe(true);
    expect(validate("agent-device-credential-clear", replyFrame.result).ok).toBe(true);
    expect(validate("agent-channel-request", setFrame).ok).toBe(true);
    expect(validate("agent-channel-reply", fixture("set-device-credential-reply").json).ok).toBe(true);
  });

  it("uses a placeholder token", () => {
    expect(set.token).toBe("PLACEHOLDER-DEVICE-TOKEN");
  });

  const badPatches: Array<[string, Record<string, unknown>]> = [
    ["empty token", { token: "" }],
    ["4097-char token", { token: "t".repeat(4097) }],
    ["non-uuid deviceId", { deviceId: "not-a-uuid" }],
    ["missing expiresAt", { expiresAt: undefined }],
    ["extra property", { extra: 1 }],
  ];
  it.each(badPatches)("set rejects %s", (_label, patch) => {
    const bad = { ...set, ...patch };
    if ("expiresAt" in patch) delete bad.expiresAt;
    expect(validate("agent-device-credential-set", bad).ok).toBe(false);
  });

  it("set accepts a 4096-char token", () => {
    expect(validate("agent-device-credential-set", { ...set, token: "t".repeat(4096) }).ok).toBe(true);
  });

  it("clear rejects extra properties", () => {
    expect(validate("agent-device-credential-clear", { x: 1 }).ok).toBe(false);
  });
});

describe("project bindings schema and frames", () => {
  const example = readJson("examples/agent-project-bindings.json") as AgentProjectBindings;
  const request = fixture("set-project-bindings-request").json as { method: string; payload: unknown };
  const reply = fixture("set-project-bindings-reply").json as { result: unknown };
  const binding = example.bindings[0]!;

  it("golden request decodes to agent.setProjectBindings with the example payload", () => {
    const [decoded] = new FrameDecoder().push(Buffer.from(fixture("set-project-bindings-request").hex, "hex"));
    expect(decoded).toEqual(request);
    expect(request.method).toBe("agent.setProjectBindings");
    expect(request.payload).toEqual(example);
    expect(validate("agent-project-bindings", request.payload).ok).toBe(true);
    expect(validate("agent-channel-request", request).ok).toBe(true);
    expect(validate("agent-device-credential-clear", reply.result).ok).toBe(true);
    expect(validate("agent-channel-reply", fixture("set-project-bindings-reply").json).ok).toBe(true);
  });

  it("accepts an empty list and 1000 bindings", () => {
    expect(validate("agent-project-bindings", { ...example, bindings: [] }).ok).toBe(true);
    expect(validate("agent-project-bindings", { ...example, bindings: Array(1000).fill(binding) }).ok).toBe(true);
  });

  it.each([
    ["extra key", { extra: 1 }],
    ["1001 bindings", { bindings: Array(1001).fill(binding) }],
    ["empty documentKey", { bindings: [{ ...binding, documentKey: "" }] }],
    ["513-char documentKey", { bindings: [{ ...binding, documentKey: "k".repeat(513) }] }],
    ["NAME_ONLY identityKind", { bindings: [{ ...binding, identityKind: "NAME_ONLY" }] }],
    ["non-uuid bindingId", { bindings: [{ ...binding, bindingId: "nope" }] }],
    ["extra binding key", { bindings: [{ ...binding, name: "x" }] }],
  ])("rejects %s", (_label, patch) => {
    expect(validate("agent-project-bindings", { ...example, ...patch }).ok).toBe(false);
  });

  it("accepts a 512-char documentKey", () => {
    expect(validate("agent-project-bindings", { ...example, bindings: [{ ...binding, documentKey: "k".repeat(512) }] }).ok).toBe(true);
  });
});
