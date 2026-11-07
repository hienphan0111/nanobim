import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CONTRACTS_DIR, validate } from "./index.js";

const read = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(CONTRACTS_DIR, "examples", name), "utf8")) as Record<string, unknown>;

const applied = read("addin-channel-focus-result.json");
const failed = read("addin-channel-focus-result-failed.json");
const ok = (v: unknown) => validate("addin-channel-focus-result", v).ok;
const without = (o: Record<string, unknown>, ...keys: string[]) =>
  Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

describe("addin-channel-focus-result", () => {
  it("accepts the APPLIED (both warnings) and FAILED examples", () => {
    expect(ok(applied)).toBe(true);
    expect(applied["warnings"]).toEqual(["CAMERA_NOT_RESTORED", "ELEMENTS_NOT_FOUND"]);
    expect(ok(failed)).toBe(true);
    expect(failed["failureCode"]).toBe("TARGET_NOT_FOUND");
  });

  it("accepts the {} reply result", () => {
    const reply = read("addin-channel-focus-result-reply.json");
    expect(reply).toEqual({});
    expect(validate("addin-channel-focus-result.json#/$defs/reply", reply).ok).toBe(true);
    expect(validate("addin-channel-focus-result.json#/$defs/reply", { x: 1 }).ok).toBe(false);
  });

  it("rejects the negative example (APPLIED without actualViewUniqueId)", () => {
    const bad = read("addin-channel-focus-result-invalid.json");
    expect(bad["status"]).toBe("APPLIED");
    expect(bad).not.toHaveProperty("actualViewUniqueId");
    expect(ok(bad)).toBe(false);
  });

  it("accepts every failureCode and an APPLIED result with no warnings or selection", () => {
    for (const failureCode of [
      "STALE",
      "DOCUMENT_CLOSED",
      "DOCUMENT_NOT_ACTIVE",
      "TARGET_NOT_FOUND",
      "VIEW_NOT_OPENABLE",
      "VIEW_NOT_ACTIVE",
    ]) {
      expect(ok({ ...failed, failureCode })).toBe(true);
    }
    expect(ok({ ...applied, warnings: [], selectedUniqueIds: [], missingElementCount: 0 })).toBe(true);
  });

  it("accepts 1000 selectedUniqueIds", () => {
    expect(ok({ ...applied, selectedUniqueIds: Array.from({ length: 1000 }, (_, i) => `e${i}`) })).toBe(true);
  });

  it.each([
    ["APPLIED with failureCode", { ...applied, failureCode: "STALE" }],
    ["FAILED with actualViewUniqueId", { ...failed, actualViewUniqueId: "v" }],
    ["FAILED without failureCode", without(failed, "failureCode")],
    ["APPLIED without actualViewUniqueId", without(applied, "actualViewUniqueId")],
    ["unknown failureCode", { ...failed, failureCode: "UNKNOWN" }],
    ["unknown status", { ...applied, status: "CAPTURED" }],
    ["unknown warning", { ...applied, warnings: ["OTHER"] }],
    ["MODEL_CHANGED_SINCE_CAPTURE warning", { ...applied, warnings: ["MODEL_CHANGED_SINCE_CAPTURE"] }],
    ["duplicated warning", { ...applied, warnings: ["CAMERA_NOT_RESTORED", "CAMERA_NOT_RESTORED"] }],
    ["3 warnings", { ...applied, warnings: ["CAMERA_NOT_RESTORED", "ELEMENTS_NOT_FOUND", "CAMERA_NOT_RESTORED"] }],
    ["1001 selectedUniqueIds", { ...applied, selectedUniqueIds: Array.from({ length: 1001 }, (_, i) => `e${i}`) }],
    ["empty actualViewUniqueId", { ...applied, actualViewUniqueId: "" }],
    ["empty documentKey", { ...applied, documentKey: "" }],
    ["negative epoch", { ...applied, epoch: -1 }],
    ["non-uuid workId", { ...applied, workId: "x" }],
    ["missingElementCount -1", { ...applied, missingElementCount: -1 }],
    ["unknown member", { ...applied, extra: 1 }],
  ])("rejects %s", (_n, v) => {
    expect(ok(v)).toBe(false);
  });

  it("requires the common members", () => {
    for (const key of ["workId", "status", "documentKey", "epoch", "selectedUniqueIds", "warnings", "missingElementCount"]) {
      expect(ok(without(applied, key))).toBe(false);
    }
  });
});
