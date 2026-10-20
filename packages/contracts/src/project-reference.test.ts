import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CONTRACTS_DIR, validate } from "./index.js";

const example = JSON.parse(
  readFileSync(join(CONTRACTS_DIR, "examples", "project-reference.json"), "utf8"),
) as Record<string, unknown>;

describe("project-reference etag", () => {
  it("accepts the synthetic example", () => {
    expect(validate("project-reference", example)).toEqual({ ok: true });
  });

  it("rejects a reference without etag", () => {
    const { etag: _omitted, ...rest } = example;
    expect(validate("project-reference", rest).ok).toBe(false);
  });

  it("rejects an empty etag", () => {
    expect(validate("project-reference", { ...example, etag: "" }).ok).toBe(false);
  });

  it("rejects an etag over 1024 characters", () => {
    expect(validate("project-reference", { ...example, etag: "e".repeat(1025) }).ok).toBe(false);
  });
});
