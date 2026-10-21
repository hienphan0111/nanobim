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
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findBreakingChanges } from "../scripts/contract-compare.js";
import { extractSurface } from "../scripts/contract-surface.js";
import type { ContractSurface } from "../scripts/contract-surface.js";
import { BASELINE_FILE, CONTRACTS_DIR, serialiseSurface } from "../scripts/write-contract-baseline.js";

const REGENERATE = "npm run baseline:contracts -w @mach-bim/contracts";

/** Fixed synthetic surface; independent of the committed baseline and docs/prd. */
function fixture(): ContractSurface {
  return {
    operations: {
      getJob: {
        method: "GET",
        path: "/jobs/{id}",
        statusCodes: ["200", "428"],
        requiredParameters: ["id:path"],
        requestSchema: null,
        responseSchemas: { "200": "./schemas/job.json", "428": "./schemas/error.json" },
      },
      cancelJob: {
        method: "POST",
        path: "/jobs/{id}/cancel",
        statusCodes: ["202"],
        requiredParameters: ["id:path"],
        requestSchema: "./schemas/job-cancel.json",
        responseSchemas: { "202": "./schemas/job.json" },
      },
    },
    schemas: {
      "job.json": {
        refs: {},
        objects: { "/": { required: ["state"], properties: ["state"], additionalProperties: false } },
        enums: { "/properties/state": ["QUEUED", "CANCELLED"] },
      },
      "job-cancel.json": {
        refs: {},
        objects: { "/": { required: ["reason"], properties: ["reason"], additionalProperties: false } },
        enums: { "/properties/reason": ["USER", "TIMEOUT"] },
      },
      "error.json": {
        refs: { "/": "common.json#/$defs/error" },
        objects: {},
        enums: {},
      },
      "common.json": {
        refs: {},
        objects: {
          "/$defs/error": { required: ["message"], properties: ["message"], additionalProperties: false },
        },
        enums: {},
      },
    },
    requestSchemaFiles: ["job-cancel.json"],
    responseSchemaFiles: ["common.json", "error.json", "job.json"],
    bridge: { "jobs.get": "getJob" },
    catalog: { getJob: "SCHEMA_BASELINE", cancelJob: "SCHEMA_BASELINE" },
  };
}

function breaking(change: (s: ContractSurface) => void): string[] {
  const after = fixture();
  change(after);
  return findBreakingChanges(fixture(), after);
}

describe("contract compatibility", () => {
  it("current contracts match the committed baseline", () => {
    const baseline = JSON.parse(readFileSync(BASELINE_FILE, "utf8")) as ContractSurface;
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
  });

  it("reports a removed operation", () => {
    expect(breaking((s) => delete s.operations["getJob"])).toContain("operation getJob: removed");
  });

  it("reports a removed status code", () => {
    const found = breaking((s) => {
      s.operations["getJob"]!.statusCodes = ["200"];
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

  it("reports a newly required request field", () => {
    const found = breaking((s) => {
      const shape = s.schemas["job-cancel.json"]!.objects["/"]!;
      shape.properties.push("extra");
      shape.required.push("extra");
    });
    expect(found).toEqual(["schema job-cancel.json#/: new required field extra"]);
  });

  it("reports a required field added through allOf, but not an optional property", () => {
    const optional = breaking((s) => s.schemas["job-cancel.json"]!.objects["/"]!.properties.push("extra"));
    expect(optional).toEqual([]);
    const found = breaking((s) => {
      const schema = s.schemas["job-cancel.json"]!;
      schema.objects["/"]!.properties.push("extra");
      schema.objects["/allOf/0"] = { required: ["extra"], properties: [], additionalProperties: null };
    });
    expect(found).toEqual(["schema job-cancel.json#/allOf/0: new required field extra"]);
  });

  it("does not flag required inside a newly added optional property", () => {
    const found = breaking((s) => {
      const schema = s.schemas["job-cancel.json"]!;
      schema.objects["/"]!.properties.push("detail");
      schema.objects["/properties/detail"] = { required: ["x"], properties: ["x"], additionalProperties: false };
    });
    expect(found).toEqual([]);
  });

  it("reports a removed response property", () => {
    const found = breaking((s) => (s.schemas["job.json"]!.objects["/"]!.properties = []));
    expect(found).toContain("schema job.json#/: property state removed");
  });

  it("treats response reachability as transitive through $ref", () => {
    const found = breaking((s) => (s.schemas["common.json"]!.objects["/$defs/error"]!.properties = []));
    expect(found).toEqual(["schema common.json#/$defs/error: property message removed"]);
  });

  it("reports a re-pointed $ref", () => {
    const found = breaking((s) => (s.schemas["error.json"]!.refs["/"] = "common.json#/$defs/context"));
    expect(found).toEqual(["schema error.json#/: $ref common.json#/$defs/error changed to common.json#/$defs/context"]);
  });

  it("reports a removed enum value", () => {
    const found = breaking((s) => (s.schemas["job.json"]!.enums["/properties/state"] = ["QUEUED"]));
    expect(found).toEqual(['schema job.json#/properties/state: enum value "CANCELLED" removed']);
  });

  it("reports an enum value added on the request side only", () => {
    expect(breaking((s) => s.schemas["job.json"]!.enums["/properties/state"]!.push("NEW"))).toEqual([]);
    const found = breaking((s) => s.schemas["job-cancel.json"]!.enums["/properties/reason"]!.push("NEW"));
    expect(found).toEqual(['schema job-cancel.json#/properties/reason: enum value "NEW" added to request-side schema']);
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
    expect(breaking((s) => delete s.bridge["jobs.get"])).toEqual(["bridge method jobs.get: removed"]);
  });

  it("does not classify additive changes as breaking", () => {
    const before = fixture();
    const after = fixture();
    after.schemas["job.json"]!.objects["/"]!.properties.push("optionalExtra");
    after.operations["brandNewOperation"] = structuredClone(after.operations["getJob"]!);
    after.catalog["brandNewOperation"] = "SCHEMA_BASELINE";
    expect(findBreakingChanges(before, after)).toEqual([]);
    expect(serialiseSurface(after)).not.toBe(serialiseSurface(before));
  });

  it("extracts $ref targets and transitive reachability from contract files", () => {
    const dir = mkdtempSync(join(tmpdir(), "contracts-"));
    mkdirSync(join(dir, "schemas"));
    writeFileSync(
      join(dir, "openapi.yaml"),
      [
        "paths:",
        "  /jobs:",
        "    get:",
        "      operationId: listJobs",
        "      responses:",
        "        '400':",
        "          content:",
        "            application/json:",
        "              schema: { $ref: './schemas/error.json' }",
        "",
      ].join("\n"),
    );
    const write = (name: string, value: unknown) => writeFileSync(join(dir, name), JSON.stringify(value));
    const common = { $defs: { error: { type: "object", required: ["message"], properties: { message: {} } } } };
    write("schemas/common.json", common);
    write("schemas/error.json", { $ref: "common.json#/$defs/error" });
    write("desktop-bridge.json", { entries: [] });
    writeFileSync(join(dir, "operation-catalog.csv"), "operationId,contractStatus\nlistJobs,SCHEMA_BASELINE\n");

    const before = extractSurface(dir);
    expect(before.schemas["error.json"]!.refs).toEqual({ "/": "common.json#/$defs/error" });
    expect(before.responseSchemaFiles).toEqual(["common.json", "error.json"]);

    write("schemas/error.json", { $ref: "common.json#/$defs/context" });
    expect(findBreakingChanges(before, extractSurface(dir))).toHaveLength(1);

    write("schemas/error.json", { $ref: "common.json#/$defs/error" });
    write("schemas/common.json", { $defs: { error: { type: "object", required: ["message"], properties: {} } } });
    expect(findBreakingChanges(before, extractSurface(dir))).toEqual([
      "schema common.json#/$defs/error: property message removed",
    ]);
  });
});
