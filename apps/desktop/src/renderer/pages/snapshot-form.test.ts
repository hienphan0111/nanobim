import { describe, expect, it } from "vitest";
import {
  DEFAULT_FIELDS,
  isFormValid,
  parseLines,
  validateFields,
  validateUniqueIds,
} from "./snapshot-form.js";

const GUID = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";
const lines = (n: number, p = "id") =>
  Array.from({ length: n }, (_, i) => `${p}${i}`).join("\n");

describe("parseLines", () => {
  it("trims, drops blanks and dedupes", () => {
    expect(parseLines(" a \n\n a\r\nb ")).toEqual(["a", "b"]);
  });
});

describe("validateUniqueIds", () => {
  it("bounds", () => {
    expect(validateUniqueIds(lines(10000)).ok).toBe(true);
    expect(validateUniqueIds(lines(10001))).toEqual({
      ok: false,
      error: "TOO_MANY",
    });
    expect(validateUniqueIds("")).toEqual({ ok: false, error: "EMPTY" });
    expect(validateUniqueIds(" \n \r\n")).toEqual({
      ok: false,
      error: "EMPTY",
    });
  });
  it("counts duplicates once", () => {
    expect(validateUniqueIds(`${lines(10000)}\nid0`).ok).toBe(true);
  });
});

describe("validateFields", () => {
  it("accepts builtin and shared", () => {
    expect(validateFields(`builtin:ALL_MODEL_MARK\nshared:${GUID}`)).toEqual({
      ok: true,
      values: ["builtin:ALL_MODEL_MARK", `shared:${GUID}`],
    });
  });
  it.each([
    ["builtin:all_model_mark"],
    [`shared:${GUID.toUpperCase().replace("SHARED", "shared")}`],
    ["shared:not-a-guid"],
  ])("rejects %s with its 1-based line", (bad) => {
    expect(validateFields(`builtin:A\n\n${bad}`)).toEqual({
      ok: false,
      error: { invalidLine: 3, text: bad },
    });
  });
  it("reports the first invalid line", () => {
    expect(validateFields("builtin:A\nx\ny")).toMatchObject({
      error: { invalidLine: 2 },
    });
  });
  it("empty and limits", () => {
    expect(validateFields("  ")).toEqual({ ok: false, error: "EMPTY" });
  });
  it("101 unique -> TOO_MANY, duplicates count once", () => {
    const mk = (n: number) =>
      Array.from(
        { length: n },
        (_, i) =>
          `shared:${i.toString(16).padStart(8, "0")}-0000-0000-0000-000000000000`,
      );
    expect(validateFields(mk(101).join("\n"))).toEqual({
      ok: false,
      error: "TOO_MANY",
    });
    expect(validateFields([...mk(100), mk(100)[0]].join("\n")).ok).toBe(true);
  });
  it("defaults are valid", () => {
    expect(validateFields(DEFAULT_FIELDS.join("\n")).ok).toBe(true);
  });
});

describe("isFormValid", () => {
  const f = DEFAULT_FIELDS.join("\n");
  it("validates ids only for EXPLICIT_IDS", () => {
    expect(
      isFormValid({ kind: "ACTIVE_VIEW", idsText: "", fieldsText: f }),
    ).toBe(true);
    expect(
      isFormValid({ kind: "EXPLICIT_IDS", idsText: "", fieldsText: f }),
    ).toBe(false);
    expect(
      isFormValid({ kind: "EXPLICIT_IDS", idsText: "a", fieldsText: f }),
    ).toBe(true);
    expect(
      isFormValid({ kind: "ACTIVE_VIEW", idsText: "", fieldsText: "" }),
    ).toBe(false);
  });
});
