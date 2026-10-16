import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CONTRACTS_DIR, getValidator, listSchemaNames, validate } from "./index.js";

const examplesDir = join(CONTRACTS_DIR, "examples");
const schemaNames = new Set(listSchemaNames());
const pairs = readdirSync(examplesDir)
  .filter((f) => f.endsWith(".json"))
  .map((f) => f.slice(0, -".json".length))
  .filter((n) => schemaNames.has(n));

describe("contracts", () => {
  it("compiles every schema without strict-mode warnings", () => {
    const warn = vi.spyOn(console, "warn");
    try {
      expect(schemaNames.size).toBeGreaterThan(0);
      for (const name of schemaNames) expect(() => getValidator(name)).not.toThrow();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("finds example/schema pairs", () => {
    expect(pairs.length).toBeGreaterThan(0);
  });

  it.each(pairs)("example %s validates against its schema", (name) => {
    const data: unknown = JSON.parse(readFileSync(join(examplesDir, `${name}.json`), "utf8"));
    expect(validate(name, data)).toEqual({ ok: true });
  });

  it("throws for an unknown schema", () => {
    expect(() => getValidator("does-not-exist")).toThrow(/Unknown/);
  });

  it("reports a missing required field with a JSON-pointer path", () => {
    const result = validate("issue-create", {});
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toContainEqual(
        expect.objectContaining({ path: "/title", code: "required" }),
      );
    }
  });

  it("reports an extra property when additionalProperties is false", () => {
    const result = validate("issue-create", { title: "x", bogus: 1 });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toContainEqual(
        expect.objectContaining({ path: "/bogus", code: "additionalProperties" }),
      );
    }
  });

  it("reports a path for wrong types", () => {
    const result = validate("issue-create", { title: 5 });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toContainEqual(expect.objectContaining({ path: "/title", code: "type" }));
    }
  });
});
