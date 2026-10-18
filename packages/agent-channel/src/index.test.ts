import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  FrameDecoder,
  MAX_FRAME_BYTES,
  buildPipeName,
  createHello,
  encodeFrame,
  validateHello,
  verifyHelloAck,
} from "./index.js";

const helloInput = {
  clientInstanceId: "123e4567-e89b-42d3-a456-426614174000",
  clientBuildHash: "a".repeat(64),
  expectedAgentBuildHash: "b".repeat(64),
  clientProcessId: 4242,
  requestedCapabilities: ["x"],
};

function header(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n, 0);
  return b;
}

describe("frame codec", () => {
  it("round-trips, including byte-at-a-time and multi-frame chunks", () => {
    const msgs = [{ a: 1, s: "héllo ✓" }, [1, 2], "x"];
    const bytes = Buffer.concat(msgs.map(encodeFrame));
    expect(new FrameDecoder().push(bytes)).toEqual(msgs);
    const d = new FrameDecoder();
    const out: unknown[] = [];
    for (const byte of bytes) out.push(...d.push(Uint8Array.of(byte)));
    expect(out).toEqual(msgs);
  });

  it("uses a little-endian uint32 length header", () => {
    const f = encodeFrame({ a: 1 });
    expect(f.readUInt32LE(0)).toBe(f.length - 4);
  });

  it("encode throws FRAME_TOO_LARGE above the limit", () => {
    expect(() => encodeFrame("x".repeat(MAX_FRAME_BYTES))).toThrowError(
      expect.objectContaining({ code: "FRAME_TOO_LARGE" }),
    );
    expect(() => encodeFrame("x".repeat(MAX_FRAME_BYTES - 2))).not.toThrow();
  });

  it("errors on oversized length without buffering payload", () => {
    const d = new FrameDecoder();
    expect(() => d.push(header(MAX_FRAME_BYTES + 1))).toThrowError(
      expect.objectContaining({ code: "FRAME_TOO_LARGE" }),
    );
    expect(d.state).toBe("error");
    expect(() => d.push(Buffer.from("{}"))).toThrowError(
      expect.objectContaining({ code: "DECODER_FAILED" }),
    );
  });

  it("errors on invalid UTF-8", () => {
    const d = new FrameDecoder();
    expect(() => d.push(Buffer.concat([header(2), Buffer.from([0xc3, 0x28])]))).toThrowError(
      expect.objectContaining({ code: "INVALID_UTF8" }),
    );
    expect(d.state).toBe("error");
  });

  it("errors on invalid JSON", () => {
    const d = new FrameDecoder();
    const p = Buffer.from("{nope");
    expect(() => d.push(Buffer.concat([header(p.length), p]))).toThrowError(
      expect.objectContaining({ code: "INVALID_JSON" }),
    );
    expect(d.state).toBe("error");
  });
});

describe("hello", () => {
  it("creates valid hellos with distinct nonces", () => {
    const a = createHello(helloInput);
    const b = createHello(helloInput);
    expect(validateHello(a)).toEqual({ ok: true });
    expect(a.nonce).toMatch(/^[a-f0-9]{64}$/);
    expect(a.nonce).not.toBe(b.nonce);
  });

  it("rejects invalid hellos", () => {
    expect(validateHello({ ...createHello(helloInput), nonce: "short" }).ok).toBe(false);
  });
});

describe("buildPipeName", () => {
  it("builds a hashed pipe name that does not leak the SID", () => {
    const sid = "S-1-5-21-1-2-3-1001";
    const name = buildPipeName(sid);
    expect(name).toMatch(/^\\\\\.\\pipe\\mach-bim-agent-[a-f0-9]{32}$/);
    expect(name).not.toContain(sid);
    expect(buildPipeName(sid)).toBe(name);
  });

  it.each(["", "token-abc", "S-1-5-21\\..\\x", "S-2-1", "S-1-5 ", "xS-1-5"])(
    "rejects %j",
    (v) => {
      expect(() => buildPipeName(v)).toThrow();
    },
  );
});

describe("hello ack", () => {
  const hello = createHello(helloInput);
  const ack = {
    bridgeVersion: 1,
    nonce: hello.nonce,
    agentBuildHash: "b".repeat(64),
    capabilities: ["x"],
    acceptedAt: "2026-10-18T00:00:00Z",
  };

  it("accepts an ack echoing the nonce", () => {
    expect(verifyHelloAck(hello, ack)).toEqual({ ok: true, ack });
  });

  it("rejects a wrong nonce", () => {
    expect(verifyHelloAck(hello, { ...ack, nonce: "0".repeat(64) })).toEqual({
      ok: false,
      code: "NONCE_MISMATCH",
    });
  });

  it("rejects a wrong agent build hash and malformed acks", () => {
    expect(verifyHelloAck(hello, { ...ack, agentBuildHash: "c".repeat(64) })).toEqual({
      ok: false,
      code: "AGENT_BUILD_HASH_MISMATCH",
    });
    expect(verifyHelloAck(hello, { nonce: hello.nonce })).toEqual({ ok: false, code: "ACK_INVALID" });
  });
});

describe("pipe-name fixture", () => {
  const fixture = JSON.parse(
    readFileSync(new URL("../pipe-name.fixture.json", import.meta.url), "utf8"),
  ) as { cases: Array<{ sid: string; pipeName: string }> };

  it.each(fixture.cases)("matches $sid", ({ sid, pipeName }) => {
    expect(buildPipeName(sid)).toBe(pipeName);
  });
});
