import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CONTRACTS_DIR, validate } from "@mach-bim/contracts";
import { MAX_FRAME_BYTES, encodeFrame } from "./frame-codec.js";

const read = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(CONTRACTS_DIR, "examples", name), "utf8")) as Record<string, unknown>;

const chunk = read("agent-viewpoint-image-chunk.json");
const readReq = read("agent-viewpoint-image-read.json");
const MAX_B64 = 699052;

describe("agent.readViewpointImage contracts", () => {
  it("accepts the examples", () => {
    expect(validate("agent-viewpoint-image-read", readReq).ok).toBe(true);
    expect(validate("agent-viewpoint-image-chunk", chunk).ok).toBe(true);
    expect(validate("agent-channel-request", read("agent-channel-request-read-viewpoint-image.json")).ok).toBe(true);
    expect(validate("agent-channel-reply", read("agent-channel-reply-read-viewpoint-image.json")).ok).toBe(true);
  });

  it("accepts a middle chunk with a numeric nextOffset", () => {
    expect(validate("agent-viewpoint-image-chunk", { ...chunk, offset: 0, nextOffset: 524288 }).ok).toBe(true);
  });

  it.each([
    ["dataBase64 over 699052", { ...chunk, dataBase64: "A".repeat(MAX_B64 + 1) }],
    ["negative offset", { ...chunk, offset: -1 }],
    ["missing nextOffset", { ...chunk, nextOffset: undefined }],
    ["byteLength 8388609", { ...chunk, byteLength: 8388609 }],
    ["unknown member", { ...chunk, extra: 1 }],
  ])("rejects chunk with %s", (_n, v) => {
    expect(validate("agent-viewpoint-image-chunk", v).ok).toBe(false);
  });

  it.each([
    ["negative offset", { ...readReq, offset: -1 }],
    ["non-uuid projectId", { ...readReq, projectId: "x" }],
    ["unknown member", { ...readReq, extra: 1 }],
  ])("rejects read with %s", (_n, v) => {
    expect(validate("agent-viewpoint-image-read", v).ok).toBe(false);
  });

  it("encodes the largest valid chunk reply without FRAME_TOO_LARGE", () => {
    const largest = { ...chunk, byteLength: 8388608, offset: 7864320, dataBase64: "A".repeat(MAX_B64), nextOffset: null };
    expect(validate("agent-viewpoint-image-chunk", largest).ok).toBe(true);
    const frame = encodeFrame({ requestId: Number.MAX_SAFE_INTEGER, ok: true, result: largest });
    expect(frame.length).toBeLessThanOrEqual(MAX_FRAME_BYTES);
  });
});
