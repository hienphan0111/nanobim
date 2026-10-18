import { validate } from "@mach-bim/contracts";
import { describe, expect, it } from "vitest";
import { setManualValue, type Quantity } from "./index.js";

const base: Quantity = { value: 1, quantityKind: "length", unit: "m", origin: "AUTO", reviewStatus: "APPROVED" };

describe("setManualValue", () => {
  it("sets origin MANUAL and leaves an APPROVED reviewStatus unchanged", () => {
    expect(setManualValue(base, 2)).toEqual({ ...base, value: 2, origin: "MANUAL" });
    expect(setManualValue(base, 1).reviewStatus).toBe("APPROVED");
  });
  it("keeps null distinct from 0", () => {
    expect(setManualValue(base, null).value).toBeNull();
    expect(setManualValue(base, 0).value).toBe(0);
  });
  it("produces a quantity valid against common.json#/$defs/quantity", () => {
    expect(validate("common.json#/$defs/quantity", setManualValue(base, 0))).toEqual({ ok: true });
  });
});
