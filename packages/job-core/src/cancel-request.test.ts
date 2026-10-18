import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import { buildCancelJobPayload, buildGetJobPayload } from "./cancel-request.js";

const P = "00000000-0000-4000-8000-000000000001";
const J = "00000000-0000-4000-8000-000000000013";

const bridgePath = join(dirname(fileURLToPath(import.meta.url)), "../../../docs/prd/contracts/desktop-bridge.json");
const entries = (JSON.parse(readFileSync(bridgePath, "utf8")) as {
  entries?: { method: string; payloadSchema: Record<string, any> }[];
  methods?: { method: string; payloadSchema: Record<string, any> }[];
});
const list = entries.entries ?? entries.methods ?? [];
const schemaFor = (method: string) => {
  const s = structuredClone(list.find((e) => e.method === method)!.payloadSchema);
  return s;
};
const ajv = addFormats(new Ajv2020({ strict: false }));
const schemasDir = join(dirname(bridgePath), "schemas");
ajv.addSchema({ ...JSON.parse(readFileSync(join(schemasDir, "job-cancel.json"), "utf8")), $id: "job-cancel.json" });

describe("buildGetJobPayload", () => {
  it("validates against the bridge entry", () => {
    const r = buildGetJobPayload({ projectId: P, jobId: J });
    expect(r.ok && ajv.validate(schemaFor("shared.getJob"), r.payload)).toBe(true);
  });
  it("rejects non-uuid ids", () => {
    expect(buildGetJobPayload({ projectId: "x", jobId: J }).ok).toBe(false);
  });
});

describe("buildCancelJobPayload", () => {
  it("validates against the bridge schema minus Idempotency-Key", () => {
    const r = buildCancelJobPayload({ projectId: P, jobId: J, reason: "wrong model", ifMatch: '"etag-1"' });
    if (!r.ok) throw new Error("expected ok");
    const schema = schemaFor("shared.cancelJob");
    delete schema.properties.header.properties["Idempotency-Key"];
    schema.properties.header.required = schema.properties.header.required.filter((k: string) => k !== "Idempotency-Key");
    expect(ajv.validate(schema, r.payload)).toBe(true);
    expect(r.payload.header).toEqual({ "If-Match": '"etag-1"' });
    expect(JSON.stringify(r.payload)).not.toMatch(/idempotency/i);
  });

  it("reports field errors for a blank reason or missing ifMatch", () => {
    const r = buildCancelJobPayload({ projectId: P, jobId: J, reason: "  ", ifMatch: "" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.map((e) => e.path)).toEqual(["/body/reason", "/header/If-Match"]);
  });
});
