import { readFileSync } from "node:fs";
import { join } from "node:path";
import { load } from "js-yaml";
import { describe, expect, it } from "vitest";
import { BRIDGE_REGISTRY } from "./generated/bridge-registry.js";
import { CONTRACTS_DIR, validate } from "./index.js";

type Rec = Record<string, unknown>;
const read = (name: string): Rec =>
  JSON.parse(readFileSync(join(CONTRACTS_DIR, "examples", name), "utf8")) as Rec;
const ok = (schema: string, v: unknown) => validate(schema, v).ok;
const KINDS = ["created", "triaged", "started", "submitted", "closed", "reopened", "reassigned", "edited", "commented"];

describe("issue-activity", () => {
  it.each(KINDS)("accepts the %s example", (k) => {
    const e = read(`issue-activity-${k}.json`);
    expect(ok("issue-activity", e)).toBe(true);
    expect(e["kind"]).toBe(k.toUpperCase());
  });
  const base = read("issue-activity-submitted.json");
  it.each([
    ["unknown kind", { kind: "DELETED" }],
    ["note over 10000", { note: "x".repeat(10001) }],
    ["extra property", { extra: 1 }],
    ["status in changedFields", { changedFields: ["status"] }],
    ["duplicate changedFields", { changedFields: ["title", "title"] }],
    ["unknown status", { toStatus: "DONE" }],
    ["non-uuid evidence", { evidenceRevisionIds: ["x"] }],
  ])("rejects %s", (_n, patch) => expect(ok("issue-activity", { ...base, ...patch })).toBe(false));
  it("accepts a 10000 char and an empty note, and null actor and statuses", () => {
    expect(ok("issue-activity", { ...base, note: "x".repeat(10000) })).toBe(true);
    expect(ok("issue-activity", { ...base, note: "", actorId: null, fromStatus: null, toStatus: null })).toBe(true);
  });
  it.each(Object.keys(base))("requires %s", (key) => {
    const { [key]: _drop, ...rest } = base;
    expect(ok("issue-activity", rest)).toBe(false);
  });
  it("lists pages with the issue-list envelope", () => {
    expect(ok("issue-activity-list", read("issue-activity-list.json"))).toBe(true);
    expect(ok("issue-activity-list", read("issue-activity-list-last-page.json"))).toBe(true);
    expect(ok("issue-activity-list", { items: [] })).toBe(false);
    expect(ok("issue-activity-list", { items: [{}], nextCursor: null })).toBe(false);
  });
});

describe("issue activity and evidence bridge methods", () => {
  it("registers the two methods with the right flags", () => {
    expect(BRIDGE_REGISTRY["shared.listIssueActivity"]).toMatchObject({
      target: "shared", operationId: "listIssueActivity",
      route: "GET /projects/{projectId}/issues/{issueId}/activity", phase: "P2", mutation: false,
    });
    expect(BRIDGE_REGISTRY).not.toHaveProperty("assets.uploadIssueEvidence");
    expect(BRIDGE_REGISTRY["assets.getIssueEvidenceImage"]).toMatchObject({ target: "desktop", route: null, mutation: false });
  });
  it("gives getIssueEvidenceImage its own result schema and the viewpoint image status", () => {
    const bridge = JSON.parse(readFileSync(join(CONTRACTS_DIR, "desktop-bridge.json"), "utf8")) as { entries: { method: string; resultSchema: unknown; status: string }[] };
    const by = (m: string) => bridge.entries.find((e) => e.method === m);
    expect(by("assets.getIssueEvidenceImage")?.resultSchema).toEqual({ $ref: "issue-evidence-image.json" });
    expect(by("assets.getIssueEvidenceImage")?.status).toBe(by("assets.getViewpointImage")?.status);
    expect(by("assets.uploadIssueEvidence")).toBeUndefined();
    expect(by("shared.listIssueActivity")?.status).toBe(by("shared.listIssues")?.status);
  });
  it("accepts the command and result examples", () => {
    for (const n of ["list-issue-activity", "get-issue-evidence-image"])
      expect(ok("desktop-command", read(`desktop-command-${n}.json`))).toBe(true);
    for (const n of ["list-issue-activity", "get-issue-evidence-image", "get-issue-evidence-image-jpeg"])
      expect(ok("desktop-result", read(`desktop-result-${n}.json`))).toBe(true);
  });
  it("validates evidence images up to 20 MiB, png and jpeg only", () => {
    const img = (read("desktop-result-get-issue-evidence-image-jpeg.json") as { result: Rec }).result;
    expect(img["byteLength"]).toBe(20971520);
    expect(ok("issue-evidence-image", img)).toBe(true);
    expect(ok("issue-evidence-image", { ...img, byteLength: 20971521 })).toBe(false);
    expect(ok("issue-evidence-image", { ...img, byteLength: 0 })).toBe(false);
    expect(ok("issue-evidence-image", { ...img, mediaType: "image/gif" })).toBe(false);
    expect(ok("issue-evidence-image", { ...img, imageUrl: "https://x/y" })).toBe(false);
    expect(ok("issue-evidence-image", { ...img, extra: 1 })).toBe(false);
  });
  it("is bundled offline: issue-evidence-image embedded unchanged, no upload method left", () => {
    const text = readFileSync(join(CONTRACTS_DIR, "openapi.bundled.yaml"), "utf8");
    const schemas = (load(text) as { components: { schemas: Record<string, { oneOf?: { properties: { method: { const?: string }; result?: unknown; ok?: unknown } }[] }> } }).components.schemas;
    expect(schemas["issue-evidence-image"]).toEqual(JSON.parse(readFileSync(join(CONTRACTS_DIR, "schemas", "issue-evidence-image.json"), "utf8")));
    const success = schemas["desktop-result"]?.oneOf?.find((b) => b.properties.method.const === "assets.getIssueEvidenceImage");
    expect(success?.properties.result).toEqual({ $ref: "#/components/schemas/issue-evidence-image" });
    expect(text).not.toContain("assets.uploadIssueEvidence");
  });
  it("bounds listIssueActivity limit to 1-100 and requires projectId and issueId", () => {
    const c = read("desktop-command-list-issue-activity.json") as { payload: { path: Rec; query: Rec } };
    expect(ok("desktop-command", { ...c, payload: { ...c.payload, query: { limit: 101 } } })).toBe(false);
    expect(ok("desktop-command", { ...c, payload: { ...c.payload, query: { limit: 0 } } })).toBe(false);
    expect(ok("desktop-command", { ...c, payload: { path: { projectId: c.payload.path["projectId"] }, query: {} } })).toBe(false);
  });
});

describe("packaged expected-invalid examples (activity)", () => {
  it("are registered and rejected by their schema", () => {
    const index = read("index.json") as unknown as { schema: string; example: string; expect?: string }[];
    const cases: [string, string][] = [
      ["issue-activity", "issue-activity-kind-invalid.json"],
      ["issue-activity", "issue-activity-note-too-long-invalid.json"],
      ["issue-activity", "issue-activity-extra-property-invalid.json"],
      ["issue-activity", "issue-activity-changed-fields-status-invalid.json"],
      ["desktop-result", "desktop-result-get-issue-evidence-image-too-large-invalid.json"],
      ["desktop-result", "desktop-result-get-issue-evidence-image-gif-invalid.json"],
    ];
    for (const [schema, file] of cases) {
      const entry = index.find((e) => e.example === file);
      expect(entry?.schema).toBe(`../schemas/${schema}.json`);
      expect(entry?.expect).toBe("invalid");
      expect(ok(schema, read(file))).toBe(false);
    }
  });
});
