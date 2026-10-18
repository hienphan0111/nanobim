import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { CONTRACTS_DIR } from "@mach-bim/contracts";
import { revisionAccessBadge } from "./revision-access.js";
import type { RevisionLike } from "./revision-access.js";

const example = JSON.parse(
  readFileSync(`${CONTRACTS_DIR}/examples/document-revision.json`, "utf8"),
) as RevisionLike;

describe("revisionAccessBadge", () => {
  it("maps non-READY states to their key", () => {
    for (const state of ["QUARANTINED", "PROCESSING", "REJECTED"] as const) {
      expect(revisionAccessBadge({ ...example, state })).toBe(state);
    }
  });
  it("READY with checksum is READY", () =>
    expect(revisionAccessBadge({ ...example, state: "READY" })).toBe("READY"));
  it("READY without checksum is MISSING_CHECKSUM", () =>
    expect(revisionAccessBadge({ ...example, state: "READY", sha256: null })).toBe("MISSING_CHECKSUM"));
});
