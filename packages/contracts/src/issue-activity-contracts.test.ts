import { readFileSync } from "node:fs";
import { join } from "node:path";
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
  it("registers the three methods with the right flags", () => {
    expect(BRIDGE_REGISTRY["shared.listIssueActivity"]).toMatchObject({
      target: "shared", operationId: "listIssueActivity",
      route: "GET /projects/{projectId}/issues/{issueId}/activity", phase: "P2", mutation: false,
    });
    expect(BRIDGE_REGISTRY["assets.uploadIssueEvidence"]).toMatchObject({ target: "desktop", route: null, mutation: true });
    expect(BRIDGE_REGISTRY["assets.getIssueEvidenceImage"]).toMatchObject({ target: "desktop", route: null, mutation: false });
  });
  it("gives getIssueEvidenceImage the result schema of getViewpointImage", () => {
    const bridge = JSON.parse(readFileSync(join(CONTRACTS_DIR, "desktop-bridge.json"), "utf8")) as { entries: { method: string; resultSchema: unknown; status: string }[] };
    const by = (m: string) => bridge.entries.find((e) => e.method === m);
    expect(by("assets.getIssueEvidenceImage")?.resultSchema).toEqual(by("assets.getViewpointImage")?.resultSchema);
    expect(by("assets.uploadIssueEvidence")?.status).toBe(by("assets.uploadViewpointImage")?.status);
    expect(by("shared.listIssueActivity")?.status).toBe(by("shared.listIssues")?.status);
  });
  it("accepts the command and result examples", () => {
    for (const n of ["list-issue-activity", "upload-issue-evidence", "get-issue-evidence-image"])
      expect(ok("desktop-command", read(`desktop-command-${n}.json`))).toBe(true);
    for (const n of ["list-issue-activity", "upload-issue-evidence", "upload-issue-evidence-cancelled", "get-issue-evidence-image"])
      expect(ok("desktop-result", read(`desktop-result-${n}.json`))).toBe(true);
  });
  it("rejects an upload payload carrying path, bytes or a missing intentId", () => {
    const cmd = read("desktop-command-upload-issue-evidence.json") as { payload: Rec };
    expect(ok("desktop-command", read("desktop-command-upload-issue-evidence-path-invalid.json"))).toBe(false);
    expect(ok("desktop-command", { ...cmd, payload: { ...cmd.payload, data: "AAAA" } })).toBe(false);
    const { intentId: _i, ...noIntent } = cmd.payload;
    expect(ok("desktop-command", { ...cmd, payload: noIntent })).toBe(false);
  });
  it("rejects upload results that are neither a revision nor a cancel", () => {
    const r = read("desktop-result-upload-issue-evidence.json") as { result: Rec };
    expect(ok("desktop-result", { ...r, result: { cancelled: false } })).toBe(false);
    expect(ok("desktop-result", { ...r, result: { ...r.result, sizeBytes: 20 * 1048576 + 1 } })).toBe(false);
    expect(ok("desktop-result", { ...r, result: {} })).toBe(false);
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
      ["desktop-command", "desktop-command-upload-issue-evidence-path-invalid.json"],
    ];
    for (const [schema, file] of cases) {
      const entry = index.find((e) => e.example === file);
      expect(entry?.schema).toBe(`../schemas/${schema}.json`);
      expect(entry?.expect).toBe("invalid");
      expect(ok(schema, read(file))).toBe(false);
    }
  });
});
