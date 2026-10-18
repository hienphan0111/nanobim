import { describe, expect, it } from "vitest";
import { parseQuantity, validateField, validateRow } from "./index.js";

describe("parseQuantity", () => {
  it.each([
    ["0", "vi-VN", 0],
    ["0,0", "vi-VN", 0],
    ["", "vi-VN", null],
    ["   ", "en-US", null],
    ["1.234,5", "vi-VN", 1234.5],
    ["1,234.5", "en-US", 1234.5],
    ["-2,5", "vi-VN", -2.5],
  ] as const)("%j (%s) -> %j", (raw, locale, value) => {
    expect(parseQuantity(raw, { locale })).toEqual({ ok: true, value });
  });
  it.each([
    ["abc", "vi-VN"],
    ["1,234.5", "vi-VN"],
    ["1.234,5", "en-US"],
    ["1.2.3", "vi-VN"],
    ["1e3", "en-US"],
  ] as const)("%j (%s) is NOT_A_NUMBER", (raw, locale) => {
    expect(parseQuantity(raw, { locale })).toEqual({ ok: false, code: "NOT_A_NUMBER" });
  });
});

describe("validateField", () => {
  it("flags a required null, never defaulting to 0", () => {
    expect(validateField({ key: "a", required: true }, null)).toEqual({ key: "a", code: "REQUIRED" });
    expect(validateField({ key: "a", required: false }, null)).toBeUndefined();
  });
  it("accepts 0 within domain", () => {
    expect(validateField({ key: "a", required: true, min: 0, integer: true }, 0)).toBeUndefined();
  });
  it("returns min/max/integer codes", () => {
    expect(validateField({ key: "a", required: true, min: 1 }, 0)?.code).toBe("BELOW_MIN");
    expect(validateField({ key: "a", required: true, max: 1 }, 2)?.code).toBe("ABOVE_MAX");
    expect(validateField({ key: "a", required: true, integer: true }, 1.5)?.code).toBe("NOT_INTEGER");
  });
});

describe("validateRow", () => {
  it("keys errors by field key and treats missing as null", () => {
    const defs = [
      { key: "x", required: true },
      { key: "y", required: true, max: 5 },
      { key: "z", required: true },
    ];
    expect(validateRow(defs, { x: 0, y: 9 })).toEqual({
      y: { key: "y", code: "ABOVE_MAX" },
      z: { key: "z", code: "REQUIRED" },
    });
  });
});
