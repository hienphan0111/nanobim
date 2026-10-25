import { readFileSync } from "node:fs";
import { Duplex, PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { validate } from "@mach-bim/contracts";
import { AgentChannelClient, FrameDecoder, FrameError, encodeFrame, verifyHelloAck } from "./index.js";
import type { HelloMessage } from "./index.js";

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
