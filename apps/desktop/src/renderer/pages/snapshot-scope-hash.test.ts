import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { snapshotScopeCanonical, snapshotScopeHash } from "./snapshot-scope-hash";

interface Example {
  scope: { kind: string; elementRefs: string[]; viewUniqueId?: string; includeLinks: boolean; scopeHash: string };
  fields: string[];
}

const example = JSON.parse(
  readFileSync(join(__dirname, "../../../../../docs/prd/contracts/examples/snapshot-request.json"), "utf8"),
) as Example;
const base = { ...example.scope, fields: example.fields };

describe("snapshotScopeHash", () => {
  it("matches the contract example", async () => {
    expect(await snapshotScopeHash(base)).toBe(example.scope.scopeHash);
  });

  it("ignores order and duplicates", async () => {
    const messy = {
      ...base,
      elementRefs: [...example.scope.elementRefs].reverse().concat(example.scope.elementRefs),
      fields: [...example.fields].reverse().concat(example.fields),
    };
    expect(await snapshotScopeHash(messy)).toBe(example.scope.scopeHash);
  });

  it("distinguishes absent viewUniqueId from empty string", async () => {
    expect(await snapshotScopeHash({ ...base, viewUniqueId: "" })).not.toBe(await snapshotScopeHash(base));
  });

  it("sorts ordinally, not by locale", () => {
    const json = snapshotScopeCanonical({ kind: "K", elementRefs: ["a", "B", "_"], includeLinks: true, fields: [] });
    expect(json).toBe('{"kind":"K","elementRefs":["B","_","a"],"viewUniqueId":null,"includeLinks":true,"fields":[]}');
  });

  it("hashes non-ASCII ids as UTF-8", async () => {
    const input = { kind: "K", elementRefs: ["é"], includeLinks: false, fields: [] };
    const canonical = '{"kind":"K","elementRefs":["é"],"viewUniqueId":null,"includeLinks":false,"fields":[]}';
    const expected = createHash("sha256").update(canonical, "utf8").digest("hex");
    expect(await snapshotScopeHash(input)).toBe(expected);
    expect(expected).toMatch(/^[0-9a-f]{64}$/);
  });
});
