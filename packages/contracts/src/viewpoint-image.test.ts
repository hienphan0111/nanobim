import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CONTRACTS_DIR, validate } from "./index.js";

const read = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(CONTRACTS_DIR, "examples", name), "utf8")) as Record<string, unknown>;

const example = read("viewpoint-image.json");
const ok = (v: unknown) => validate("viewpoint-image", v).ok;

describe("viewpoint-image", () => {
  it("accepts the example", () => {
    expect(ok(example)).toBe(true);
  });

  it("accepts byteLength 1 and 8388608 and the maximum base64 length", () => {
    expect(ok({ ...example, byteLength: 1 })).toBe(true);
    expect(ok({ ...example, byteLength: 8388608 })).toBe(true);
    expect(ok({ ...example, dataBase64: "A".repeat(11184812) })).toBe(true);
  });

  it.each([
    ["mediaType image/jpeg", { ...example, mediaType: "image/jpeg" }],
    ["byteLength 8388609", { ...example, byteLength: 8388609 }],
    ["byteLength 0", { ...example, byteLength: 0 }],
    ["dataBase64 over the limit", { ...example, dataBase64: "A".repeat(11184813) }],
    ["uppercase sha256", { ...example, sha256: "A".repeat(64) }],
    ["short sha256", { ...example, sha256: "a".repeat(63) }],
    ["non-uuid viewpointId", { ...example, viewpointId: "nope" }],
    ["unknown member", { ...example, extra: 1 }],
  ])("rejects %s", (_n, v) => {
    expect(ok(v)).toBe(false);
  });

  it("requires every member", () => {
    for (const key of Object.keys(example)) {
      expect(ok(Object.fromEntries(Object.entries(example).filter(([k]) => k !== key)))).toBe(false);
    }
  });
});
