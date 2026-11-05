import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CONTRACTS_DIR, validate } from "./index.js";

interface Scope {
  kind: string;
  elementRefs: string[];
  viewUniqueId?: string;
  includeLinks: boolean;
  scopeHash: string;
}
interface Request {
  expectedContext: unknown;
  scope: Scope;
  fields: string[];
}

const example = JSON.parse(
  readFileSync(join(CONTRACTS_DIR, "examples", "snapshot-request.json"), "utf8"),
) as Request;

const ordinal = (values: string[]) => [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/** The canonical rule documented in snapshot-request.json. */
function scopeHash(req: Request): string {
  const { scope } = req;
  const canonical = JSON.stringify({
    kind: scope.kind,
    elementRefs: ordinal(scope.elementRefs),
    viewUniqueId: scope.viewUniqueId ?? null,
    includeLinks: scope.includeLinks,
    fields: ordinal(req.fields),
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

describe("snapshot-request scopeHash", () => {
  it("example is valid and carries the recomputed hash", () => {
    expect(validate("snapshot-request", example)).toEqual({ ok: true });
    expect(example.scope.scopeHash).toBe(scopeHash(example));
  });

  it("is independent of order and duplicates in elementRefs and fields", () => {
    const [a, b] = example.scope.elementRefs;
    const [f1, f2] = example.fields;
    if (a === undefined || b === undefined || f1 === undefined || f2 === undefined) {
      throw new Error("example needs at least two elementRefs and two fields");
    }
    const messy: Request = {
      ...example,
      scope: { ...example.scope, elementRefs: [b, a, b, a] },
      fields: [f2, f1, f2],
    };
    expect(scopeHash(messy)).toBe(example.scope.scopeHash);
  });

  it("hashes an absent viewUniqueId differently from an empty string", () => {
    const empty: Request = { ...example, scope: { ...example.scope, viewUniqueId: "" } };
    expect(scopeHash(empty)).not.toBe(scopeHash(example));
  });

  it("uses UTF-16 ordinal order where UTF-8 byte order differs", () => {
    // U+10000 starts with code unit D800, before E000, but has larger UTF-8 bytes.
    expect(ordinal(["\uE000", "\u{10000}", "\uE000"])).toEqual(["\u{10000}", "\uE000"]);
  });
});
