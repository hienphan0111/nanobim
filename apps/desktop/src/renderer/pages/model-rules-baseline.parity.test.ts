import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { BASELINE_RULESET } from "./model-rules-baseline";

interface SeedRule { id?: string; ruleVersionId?: string; [k: string]: unknown }
interface Seed { id?: string; source?: string; rules: SeedRule[]; [k: string]: unknown }

const seed = JSON.parse(
  readFileSync(fileURLToPath(new URL("../../../../../docs/prd/contracts/examples/ruleset-version.baseline.json", import.meta.url)), "utf8"),
) as Seed;

const stripIds = (r: SeedRule) => {
  const { id: _id, ruleVersionId: _rv, ...rest } = r;
  return rest;
};

describe("BASELINE_RULESET parity with the server seed", () => {
  it("has the same rules, ignoring id and ruleVersionId", () => {
    expect(JSON.parse(JSON.stringify(BASELINE_RULESET.rules))).toEqual(seed.rules.map(stripIds));
  });
  it("has the same ruleset identity", () => {
    expect({ rulesetId: BASELINE_RULESET.rulesetId, version: BASELINE_RULESET.version, title: BASELINE_RULESET.title }).toEqual({
      rulesetId: seed["rulesetId"],
      version: seed["version"],
      title: seed["title"],
    });
  });
});
