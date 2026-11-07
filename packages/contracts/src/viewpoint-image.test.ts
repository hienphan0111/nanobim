import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CONTRACTS_DIR, validate } from "./index.js";

const read = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(CONTRACTS_DIR, "examples", name), "utf8")) as Record<string, unknown>;

const example = read("viewpoint-image.json");
const ok = (v: unknown) => validate("viewpoint-image", v).ok;
const id = "00000000-0000-4000-8000-0000000000d1";

describe("viewpoint-image", () => {
  it("accepts the example", () => {
    expect(ok(example)).toBe(true);
  });

  it("carries no image bytes", () => {
    expect(example).not.toHaveProperty("dataBase64");
    expect(ok({ ...example, dataBase64: "AAAA" })).toBe(false);
  });

  it("accepts byteLength 1 and 8388608", () => {
    expect(ok({ ...example, byteLength: 1 })).toBe(true);
    expect(ok({ ...example, byteLength: 8388608 })).toBe(true);
  });

  it.each([
    ["mediaType image/jpeg", { ...example, mediaType: "image/jpeg" }],
    ["byteLength 8388609", { ...example, byteLength: 8388609 }],
    ["byteLength 0", { ...example, byteLength: 0 }],
    ["uppercase sha256", { ...example, sha256: "A".repeat(64) }],
    ["short sha256", { ...example, sha256: "a".repeat(63) }],
    ["non-uuid viewpointId", { ...example, viewpointId: "nope" }],
    ["https imageUrl", { ...example, imageUrl: "https://example.invalid/x.png" }],
    ["other app host", { ...example, imageUrl: `app://other/__viewpoint-image/${id}` }],
    ["other app path", { ...example, imageUrl: `app://mach-bim/other/${id}` }],
    ["uppercase uuid in imageUrl", { ...example, imageUrl: `app://mach-bim/__viewpoint-image/${id.toUpperCase()}` }],
    ["imageUrl with suffix", { ...example, imageUrl: `app://mach-bim/__viewpoint-image/${id}/x` }],
    ["bad expiresAt", { ...example, expiresAt: "tomorrow" }],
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
