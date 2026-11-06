import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CONTRACTS_DIR, validate } from "./index.js";

const read = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(CONTRACTS_DIR, "examples", name), "utf8")) as Record<string, unknown>;

const captured = read("addin-channel-capture-result.json");
const failed = read("addin-channel-capture-result-failed.json");
const ok = (v: unknown) => validate("addin-channel-capture-result", v).ok;
const without = (o: Record<string, unknown>, ...keys: string[]) =>
  Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

describe("addin-channel-capture-result", () => {
  it("accepts the CAPTURED and FAILED examples", () => {
    expect(ok(captured)).toBe(true);
    expect(ok(failed)).toBe(true);
  });

  it("rejects the negative example (CAPTURED without fileName)", () => {
    const bad = read("addin-channel-capture-result-invalid.json");
    expect(bad["status"]).toBe("CAPTURED");
    expect(bad).not.toHaveProperty("fileName");
    expect(ok(bad)).toBe(false);
  });

  it("accepts a null or absent camera on CAPTURED", () => {
    expect(ok({ ...captured, camera: null })).toBe(true);
    expect(ok(without(captured, "camera"))).toBe(true);
  });

  it("accepts every failureCode", () => {
    for (const failureCode of [
      "STALE",
      "DOCUMENT_CLOSED",
      "DOCUMENT_NOT_ACTIVE",
      "VIEW_NOT_ACTIVE",
      "VIEW_NOT_CAPTURABLE",
      "EXPORT_FAILED",
      "TOO_LARGE",
    ]) {
      expect(ok({ ...failed, failureCode })).toBe(true);
    }
  });

  it("accepts 1000 elementUniqueIds", () => {
    expect(ok({ ...captured, elementUniqueIds: Array.from({ length: 1000 }, (_, i) => `e${i}`) })).toBe(true);
  });

  it.each([
    ["CAPTURED with failureCode", { ...captured, failureCode: "STALE" }],
    ["FAILED with fileName", { ...failed, fileName: "a.png" }],
    ["FAILED with widthPx", { ...failed, widthPx: 10 }],
    ["FAILED with heightPx", { ...failed, heightPx: 10 }],
    ["FAILED without failureCode", without(failed, "failureCode")],
    ["CAPTURED without widthPx", without(captured, "widthPx")],
    ["CAPTURED without heightPx", without(captured, "heightPx")],
    ["CAPTURED without fileName", without(captured, "fileName")],
    ["unknown failureCode", { ...failed, failureCode: "BOOM" }],
    ["unknown status", { ...captured, status: "PENDING" }],
    ["1001 elementUniqueIds", { ...captured, elementUniqueIds: Array.from({ length: 1001 }, (_, i) => `e${i}`) }],
    ["unknown member", { ...captured, extra: 1 }],
    ["camera unknown member", { ...captured, camera: { ...(captured["camera"] as object), extra: 1 } }],
    ["camera wrong unit", { ...captured, camera: { ...(captured["camera"] as object), unit: "ft" } }],
    ["empty fileName", { ...captured, fileName: "" }],
    ["widthPx 0", { ...captured, widthPx: 0 }],
    ["heightPx 0", { ...captured, heightPx: 0 }],
    ["negative epochStart", { ...captured, epochStart: -1 }],
    ["negative epochEnd", { ...captured, epochEnd: -1 }],
    ["non-uuid workId", { ...captured, workId: "nope" }],
    ["empty documentKey", { ...captured, documentKey: "" }],
    ["empty viewUniqueId", { ...captured, viewUniqueId: "" }],
    ["missing elementUniqueIds", without(captured, "elementUniqueIds")],
  ])("rejects %s", (_n, v) => {
    expect(ok(v)).toBe(false);
  });

  it("validates the reply result {} and rejects extras", () => {
    const reply = read("addin-channel-capture-result-reply.json");
    expect(reply).toEqual({});
    expect(validate("addin-channel-capture-result.json#/$defs/reply", reply).ok).toBe(true);
    expect(validate("addin-channel-capture-result.json#/$defs/reply", { x: 1 }).ok).toBe(false);
  });

  it("references the viewpoint camera instead of copying it", () => {
    const schema = JSON.parse(
      readFileSync(join(CONTRACTS_DIR, "schemas", "addin-channel-capture-result.json"), "utf8"),
    ) as { properties: { camera: { oneOf: Record<string, unknown>[] } } };
    expect(schema.properties.camera.oneOf[0]).toEqual({
      $ref: "viewpoint.json#/properties/target/properties/camera",
    });
  });
});
