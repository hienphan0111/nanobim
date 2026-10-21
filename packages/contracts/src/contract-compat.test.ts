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

const jobSchema = {
  type: "object",
  additionalProperties: false,
  required: ["state"],
  properties: { state: { enum: ["QUEUED", "CANCELLED"] } },
};
const errorSchema = {
  $ref: "common.json#/$defs/error",
  type: "object",
  required: ["message"],
  properties: { message: { type: "string" } },
};

/** Fixed synthetic surface; independent of the committed baseline and docs/prd. */
function fixture(): ContractSurface {
  return structuredClone({
    operations: {
      getJob: {
        method: "GET",
        path: "/jobs/{id}",
        request: { parameters: { "id:path": { name: "id", in: "path", required: true, schema: { type: "string" } } }, body: null },
        responses: {
          "200": { content: { "application/json": { schema: jobSchema } } },
          "428": { content: { "application/json": { schema: errorSchema } } },
        },
      },
      cancelJob: {
        method: "POST",
        path: "/jobs/{id}/cancel",
        request: {
          parameters: {},
          body: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  additionalProperties: false,
                  required: ["reason"],
                  properties: { reason: { type: "string", enum: ["USER", "TIMEOUT"] } },
                },
              },
            },
          },
        },
        responses: { "202": { content: { "application/json": { schema: { type: "object", properties: {} } } } } },
      },
    },
    bridge: { "jobs.get": "getJob" },
    catalog: { getJob: "SCHEMA_BASELINE", cancelJob: "SCHEMA_BASELINE" },
  });
}

type Node = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const cancelSchema = (s: ContractSurface): Node =>
  (s.operations["cancelJob"]!.request.body as Node)["content"]["application/json"].schema;
const getJobSchema = (s: ContractSurface, status: string): Node =>
  (s.operations["getJob"]!.responses[status] as Node)["content"]["application/json"].schema;

function breaking(change: (s: ContractSurface) => void): string[] {
  const after = fixture();
  change(after);
  return findBreakingChanges(fixture(), after);
}

const CANCEL = "operation cancelJob request body/content/application~1json/schema";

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
    expect(breaking((s) => delete s.operations["getJob"]!.responses["428"])).toEqual([
      "operation getJob: status code 428 removed",
    ]);
  });

  it("reports a changed method or path", () => {
    expect(breaking((s) => (s.operations["getJob"]!.path = "/moved"))).toHaveLength(1);
  });

  it("reports a newly required request parameter, but not an optional one", () => {
    const param = (required: boolean) => ({ name: "x", in: "query", required });
    expect(breaking((s) => (s.operations["getJob"]!.request.parameters["x:query"] = param(false)))).toEqual([]);
    expect(breaking((s) => (s.operations["getJob"]!.request.parameters["x:query"] = param(true)))).toEqual([
      "operation getJob: new required parameter x:query",
    ]);
  });

  it("reports a newly required request field", () => {
    const found = breaking((s) => {
      const schema = cancelSchema(s);
      schema["properties"]["extra"] = { type: "string" };
      schema["required"].push("extra");
    });
    expect(found).toEqual([`${CANCEL}: new required field extra`]);
  });

  it("reports a required field added through allOf, but not an optional property", () => {
    expect(breaking((s) => (cancelSchema(s)["properties"]["extra"] = { type: "string" }))).toEqual([]);
    const found = breaking((s) => {
      const schema = cancelSchema(s);
      schema["properties"]["extra"] = { type: "string" };
      schema["allOf"] = [{ $ref: "#/$defs/c", required: ["extra"] }];
    });
    expect(found).toEqual([`${CANCEL}/allOf/0: new required field extra`]);
  });

  it("does not flag required inside a newly added optional property", () => {
    const found = breaking((s) => {
      cancelSchema(s)["properties"]["detail"] = { type: "object", required: ["x"], properties: { x: {} } };
    });
    expect(found).toEqual([]);
  });

  it("reports a removed response property", () => {
    const found = breaking((s) => delete getJobSchema(s, "200")["properties"]["state"]);
    expect(found).toEqual(["operation getJob response 200/content/application~1json/schema/properties/state: removed"]);
  });

  it("reports a removed property behind a shared $ref", () => {
    const found = breaking((s) => delete getJobSchema(s, "428")["properties"]["message"]);
    expect(found).toEqual(["operation getJob response 428/content/application~1json/schema/properties/message: removed"]);
  });

  it("reports a field dropped from a response's required list, but not a new required response field", () => {
    const dropped = breaking((s) => (getJobSchema(s, "428")["required"] = []));
    expect(dropped).toEqual([
      "operation getJob response 428/content/application~1json/schema: field message no longer required",
    ]);
    const added = breaking((s) => {
      const schema = getJobSchema(s, "200");
      schema["properties"]["extra"] = { type: "string" };
      schema["required"].push("extra");
    });
    expect(added).toEqual([]);
  });

  it("reports a re-pointed $ref", () => {
    const found = breaking((s) => (getJobSchema(s, "428")["$ref"] = "common.json#/$defs/context"));
    expect(found).toEqual([
      "operation getJob response 428/content/application~1json/schema: $ref common.json#/$defs/error changed to common.json#/$defs/context",
    ]);
  });

  it("reports a changed response type", () => {
    const found = breaking((s) => (getJobSchema(s, "200")["type"] = "array"));
    expect(found).toHaveLength(1);
  });

  it("reports a removed enum value", () => {
    const found = breaking((s) => (getJobSchema(s, "200")["properties"]["state"]["enum"] = ["QUEUED"]));
    expect(found).toEqual([
      'operation getJob response 200/content/application~1json/schema/properties/state: enum value "CANCELLED" removed',
    ]);
  });

  it("reports an enum value added on the request side only", () => {
    expect(breaking((s) => getJobSchema(s, "200")["properties"]["state"]["enum"].push("NEW"))).toEqual([]);
    const found = breaking((s) => cancelSchema(s)["properties"]["reason"]["enum"].push("NEW"));
    expect(found).toEqual([`${CANCEL}/properties/reason: enum value "NEW" added to request-side schema`]);
  });

  it("reports additionalProperties relaxed from false", () => {
    const found = breaking((s) => (cancelSchema(s)["additionalProperties"] = true));
    expect(found).toEqual([`${CANCEL}: additionalProperties relaxed from false`]);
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
    getJobSchema(after, "200")["properties"]["optionalExtra"] = { type: "string" };
    after.operations["brandNewOperation"] = structuredClone(after.operations["getJob"]!);
    after.catalog["brandNewOperation"] = "SCHEMA_BASELINE";
    expect(findBreakingChanges(before, after)).toEqual([]);
    expect(serialiseSurface(after)).not.toBe(serialiseSurface(before));
  });
});

describe("contract extraction (synthetic contract trees)", () => {
  const OPENAPI = (extra = "") =>
    [
      "paths:",
      "  /jobs/{id}:",
      "    get:",
      "      operationId: getJob",
      "      parameters:",
      "        - $ref: '#/components/parameters/Id'",
      extra,
      "      responses:",
      "        '200':",
      "          content:",
      "            application/json:",
      "              schema: { $ref: './schemas/job.json' }",
      "  /jobs:",
      "    post:",
      "      operationId: createJob",
      "      requestBody:",
      "        content:",
      "          application/json:",
      "            schema: { $ref: './schemas/create.json' }",
      "      responses:",
      "        '201':",
      "          content:",
      "            application/json:",
      "              schema: { $ref: './schemas/job.json' }",
      "components:",
      "  parameters:",
      "    Id: { name: id, in: path, required: true, schema: { type: string } }",
      "    NewRequired: { name: X-New, in: header, required: true, schema: { type: string } }",
      "",
    ].join("\n");

  function tree(files: Record<string, unknown>, openapi = OPENAPI()): string {
    const dir = mkdtempSync(join(tmpdir(), "contracts-"));
    mkdirSync(join(dir, "schemas"));
    writeFileSync(join(dir, "openapi.yaml"), openapi);
    writeFileSync(join(dir, "desktop-bridge.json"), JSON.stringify({ entries: [] }));
    writeFileSync(join(dir, "operation-catalog.csv"), "operationId,contractStatus\ngetJob,SCHEMA_BASELINE\n");
    for (const [name, value] of Object.entries(files)) writeFileSync(join(dir, "schemas", name), JSON.stringify(value));
    return dir;
  }

  const create = {
    type: "object",
    additionalProperties: false,
    required: ["name"],
    properties: { name: { type: "string" }, kind: { $ref: "common.json#/$defs/kind" } },
    $defs: { c: { required: [] } },
  };
  const job = { type: "object", properties: { origin: { $ref: "common.json#/$defs/origin" } } };
  const common = (origin: string[], kind: string[]) => ({
    $defs: { origin: { enum: origin }, kind: { enum: kind } },
  });
  const files = (over: Record<string, unknown> = {}) => ({
    "create.json": create,
    "job.json": job,
    "common.json": common(["A"], ["K"]),
    ...over,
  });

  it("inlines resolved $refs and keeps the original target", () => {
    const surface = extractSurface(tree(files()));
    const schema = (surface.operations["getJob"]!.responses["200"] as Node)["content"]["application/json"].schema;
    expect(schema["$ref"]).toBe("./schemas/job.json");
    expect(schema["properties"]["origin"]).toEqual({ $ref: "common.json#/$defs/origin", enum: ["A"] });
    expect(Object.keys(surface.operations["getJob"]!.request.parameters)).toEqual(["id:path"]);
  });

  it("marks cyclic references instead of recursing", () => {
    const loop = { type: "object", properties: { next: { $ref: "job.json" } } };
    const surface = extractSurface(tree(files({ "job.json": loop })));
    const schema = (surface.operations["getJob"]!.responses["200"] as Node)["content"]["application/json"].schema;
    expect(schema["properties"]["next"]).toEqual({ $ref: "job.json", $cycle: true });
  });

  it("reports a required header added through #/components/parameters", () => {
    const before = extractSurface(tree(files()));
    const extra = "        - $ref: '#/components/parameters/NewRequired'";
    const after = extractSurface(tree(files(), OPENAPI(extra)));
    expect(findBreakingChanges(before, after)).toEqual(["operation getJob: new required parameter X-New:header"]);
  });

  it("reports a required constraint added behind a local $ref in allOf", () => {
    const before = extractSurface(tree(files()));
    const changed = {
      ...create,
      properties: { ...create.properties, extra: { type: "string" } },
      $defs: { c: { required: ["extra"] } },
      allOf: [{ $ref: "#/$defs/c" }],
    };
    const found = findBreakingChanges(before, extractSurface(tree(files({ "create.json": changed }))));
    expect(found).toHaveLength(1);
    expect(found[0]).toContain("new required field extra");
  });

  it("treats a new enum value as breaking only where a request reaches the definition", () => {
    const before = extractSurface(tree(files()));
    const responseOnly = extractSurface(tree(files({ "common.json": common(["A", "B"], ["K"]) })));
    expect(findBreakingChanges(before, responseOnly)).toEqual([]);
    const requestSide = extractSurface(tree(files({ "common.json": common(["A"], ["K", "L"]) })));
    expect(findBreakingChanges(before, requestSide)).toHaveLength(1);
  });

  it("reports an inner hop of a chained $ref re-pointed to an identically shaped definition", () => {
    const shape = { type: "object", properties: { id: { type: "string" } } };
    const chained = (target: string) =>
      files({ "job.json": { $ref: `common.json#/$defs/${target}` }, "common.json": { $defs: { ...common(["A"], ["K"]).$defs, a: shape, b: shape } } });
    const before = extractSurface(tree(chained("a")));
    const schema = (before.operations["getJob"]!.responses["200"] as Node)["content"]["application/json"].schema;
    expect(schema["$ref"]).toBe("./schemas/job.json -> common.json#/$defs/a");
    const found = findBreakingChanges(before, extractSurface(tree(chained("b"))));
    expect(found.length).toBeGreaterThan(0);
    expect(found[0]).toContain("changed to ./schemas/job.json -> common.json#/$defs/b");
  });

  it("reports a re-pointed schema $ref and a definition that stops carrying a property", () => {
    const before = extractSurface(tree(files()));
    const repointed = extractSurface(tree(files({ "job.json": { $ref: "common.json#/$defs/kind" } })));
    expect(findBreakingChanges(before, repointed).length).toBeGreaterThan(0);
    const dropped = extractSurface(tree(files({ "job.json": { type: "object", properties: {} } })));
    // job.json is reached by getJob and createJob, so both operations report it.
    expect(findBreakingChanges(before, dropped)).toHaveLength(2);
  });
});
