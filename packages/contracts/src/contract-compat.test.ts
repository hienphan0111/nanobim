/*
 * Contract compatibility baseline
 *
 * `fixtures/contract-baseline.json` is a snapshot of the contract surface (operations, schema
 * shapes/enums, bridge methods, catalog statuses) extracted from docs/prd/contracts.
 *
 * - Breaking change (removed operation/status/property/enum value, new required request field,
 *   relaxed additionalProperties, downgraded catalog status, ...): this test fails listing each one.
 * - Additive change (new operation, optional property, response enum value): this test fails with
 *   "baseline outdated" so the baseline stays in sync.
 *
 * In both cases, regenerate in the same contract-lock PR:
 *   npm run baseline:contracts -w @mach-bim/contracts
 * An intentional breaking change is accepted by regenerating; it then shows up in the diff.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { findBreakingChanges } from "../scripts/contract-compare.js";
import { extractSurface } from "../scripts/contract-surface.js";
import type { ContractSurface } from "../scripts/contract-surface.js";
import { BASELINE_FILE, CONTRACTS_DIR, serialiseSurface } from "../scripts/write-contract-baseline.js";

const baseline = JSON.parse(readFileSync(BASELINE_FILE, "utf8")) as ContractSurface;
const REGENERATE = "npm run baseline:contracts -w @mach-bim/contracts";

function mutated(change: (s: ContractSurface) => void): ContractSurface {
  const copy = structuredClone(baseline);
  change(copy);
  return copy;
}

function breaking(change: (s: ContractSurface) => void): string[] {
  return findBreakingChanges(baseline, mutated(change));
}

describe("contract compatibility", () => {
  it("current contracts match the committed baseline", () => {
    const current = extractSurface(CONTRACTS_DIR);
    const problems = findBreakingChanges(baseline, current);
    expect(problems, `Breaking contract changes:\n${problems.join("\n")}\nIf intentional, run: ${REGENERATE}`).toEqual([]);
    expect(
      serialiseSurface(current) === serialiseSurface(baseline),
      `Contract baseline outdated. Run: ${REGENERATE}`,
    ).toBe(true);
  });

  it("baseline serialisation is deterministic", () => {
    expect(serialiseSurface(extractSurface(CONTRACTS_DIR))).toBe(serialiseSurface(extractSurface(CONTRACTS_DIR)));
    expect(readFileSync(BASELINE_FILE, "utf8")).toBe(serialiseSurface(baseline));
  });

  it("reports a removed operation", () => {
    expect(breaking((s) => delete s.operations["getJob"])).toContain("operation getJob: removed");
  });

  it("reports a removed status code", () => {
    const found = breaking((s) => {
      const op = s.operations["getJob"]!;
      op.statusCodes = op.statusCodes.filter((c) => c !== "428");
    });
    expect(found).toContain("operation getJob: status code 428 removed");
  });

  it("reports a changed method or path", () => {
    expect(breaking((s) => (s.operations["getJob"]!.path = "/moved"))).toHaveLength(1);
  });

  it("reports a newly required request parameter", () => {
    const found = breaking((s) => s.operations["getJob"]!.requiredParameters.push("x:query"));
    expect(found).toContain("operation getJob: new required parameter x:query");
  });

  it("reports a newly required request field on job-cancel", () => {
    const found = breaking((s) => {
      const shape = s.schemas["job-cancel.json"]!.objects["/"]!;
      shape.properties.push("extra");
      shape.required.push("extra");
    });
    expect(found).toEqual(["schema job-cancel.json#/: new required field extra"]);
  });

  it("reports a removed response property", () => {
    const found = breaking((s) => {
      const shape = s.schemas["job.json"]!.objects["/"]!;
      shape.properties = shape.properties.filter((p) => p !== "state");
    });
    expect(found).toContain("schema job.json#/: property state removed");
  });

  it("reports a removed enum value", () => {
    const found = breaking((s) => {
      const values = s.schemas["job.json"]!.enums["/properties/state"]!;
      s.schemas["job.json"]!.enums["/properties/state"] = values.filter((v) => v !== "CANCELLED");
    });
    expect(found).toEqual(['schema job.json#/properties/state: enum value "CANCELLED" removed']);
  });

  it("reports an enum value added on the request side only", () => {
    expect(breaking((s) => s.schemas["job.json"]!.enums["/properties/state"]!.push("NEW"))).toEqual([]);
    const requestEnum = Object.entries(baseline.schemas).flatMap(([file, schema]) =>
      baseline.requestSchemaFiles.includes(file)
        ? Object.keys(schema.enums).map((pointer) => ({ file, pointer }))
        : [],
    )[0]!;
    const found = breaking((s) => s.schemas[requestEnum.file]!.enums[requestEnum.pointer]!.push("NEW"));
    expect(found).toEqual([
      `schema ${requestEnum.file}#${requestEnum.pointer}: enum value "NEW" added to request-side schema`,
    ]);
  });

  it("reports additionalProperties relaxed from false", () => {
    const found = breaking((s) => (s.schemas["job-cancel.json"]!.objects["/"]!.additionalProperties = true));
    expect(found).toEqual(["schema job-cancel.json#/: additionalProperties relaxed from false"]);
  });

  it("reports a catalog status downgrade", () => {
    const found = breaking((s) => (s.catalog["getJob"] = "DESIGN_CATALOG_ONLY"));
    expect(found).toEqual(["catalog getJob: contractStatus downgraded from SCHEMA_BASELINE to DESIGN_CATALOG_ONLY"]);
  });

  it("reports a removed bridge method", () => {
    const method = Object.keys(baseline.bridge)[0]!;
    expect(breaking((s) => delete s.bridge[method])).toEqual([`bridge method ${method}: removed`]);
  });

  it("does not classify additive changes as breaking", () => {
    const additive = mutated((s) => {
      s.schemas["job.json"]!.objects["/"]!.properties.push("optionalExtra");
      s.operations["brandNewOperation"] = structuredClone(s.operations["getJob"]!);
      s.catalog["brandNewOperation"] = "SCHEMA_BASELINE";
    });
    expect(findBreakingChanges(baseline, additive)).toEqual([]);
    expect(serialiseSurface(additive)).not.toBe(serialiseSurface(baseline));
  });
});
