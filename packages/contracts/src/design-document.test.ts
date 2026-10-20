import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CONTRACTS_DIR, validate } from "./index.js";

const example = JSON.parse(
  readFileSync(join(CONTRACTS_DIR, "examples", "design-document.json"), "utf8"),
) as Record<string, unknown>;

describe("design-document currentRevisionId", () => {
  it("accepts the synthetic example", () => {
    expect(validate("design-document", example)).toEqual({ ok: true });
  });

  it("rejects a document without currentRevisionId", () => {
    const { currentRevisionId: _omitted, ...rest } = example;
    expect(validate("design-document", rest).ok).toBe(false);
  });

  it("rejects a non-UUID currentRevisionId", () => {
    expect(validate("design-document", { ...example, currentRevisionId: "r1" }).ok).toBe(false);
  });
});
