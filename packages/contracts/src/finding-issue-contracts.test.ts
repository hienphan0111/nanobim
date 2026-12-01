import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BRIDGE_REGISTRY } from "./generated/bridge-registry.js";
import { CONTRACTS_DIR, validate } from "./index.js";

type Rec = Record<string, unknown>;
const read = (name: string): Rec =>
  JSON.parse(readFileSync(join(CONTRACTS_DIR, "examples", name), "utf8")) as Rec;
const ok = (schema: string, v: unknown) => validate(schema, v).ok;

const FINDING_ID = "00000000-0000-4000-8000-000000000061";

describe("issue-create duplicateReason", () => {
  const base = read("issue-create.json");
  it("accepts the legacy payload and findingId + duplicateReason", () => {
    expect(ok("issue-create", base)).toBe(true);
    expect(ok("issue-create", read("issue-create-finding.json"))).toBe(true);
    expect(ok("issue-create", { ...base, findingId: FINDING_ID, duplicateReason: "x" })).toBe(true);
    expect(ok("issue-create", { ...base, findingId: FINDING_ID, duplicateReason: "x".repeat(500) })).toBe(true);
  });
  it.each([
    ["empty duplicateReason", { duplicateReason: "" }],
    ["501-char duplicateReason", { duplicateReason: "x".repeat(501) }],
    ["non-string duplicateReason", { duplicateReason: 1 }],
    ["unknown property", { extra: 1 }],
  ])("rejects %s", (_n, patch) => expect(ok("issue-create", { ...base, findingId: FINDING_ID, ...patch })).toBe(false));
});

describe("issue.findingId and finding.issueStatus", () => {
  it("accepts old payloads and a uuid or null findingId", () => {
    const issue = read("issue.json");
    expect(ok("issue", issue)).toBe(true);
    expect(ok("issue", { ...issue, findingId: FINDING_ID })).toBe(true);
    expect(ok("issue", { ...issue, findingId: null })).toBe(true);
    expect(ok("issue", read("issue-extended.json"))).toBe(true);
    expect(ok("issue", { ...issue, findingId: "nope" })).toBe(false);
  });
  it("accepts a finding with and without issueStatus, status or null", () => {
    const finding = read("finding.json");
    expect(ok("finding", finding)).toBe(true);
    expect(ok("finding", read("finding-with-issue.json"))).toBe(true);
    expect(ok("finding", { ...finding, issueStatus: null })).toBe(true);
    expect(ok("finding", { ...finding, issueStatus: "CLOSED" })).toBe(true);
    expect(ok("finding", { ...finding, issueStatus: "DONE" })).toBe(false);
    expect(ok("finding", { ...finding, extra: 1 })).toBe(false);
  });
});

describe("issue-finding-status", () => {
  const unseen = read("issue-finding-status.json");
  const failing = read("issue-finding-status-still-failing.json");
  const latest = failing.latest as Rec;
  it("accepts latest null and STILL_FAILING", () => {
    expect(unseen.latest).toBeNull();
    expect(ok("issue-finding-status", unseen)).toBe(true);
    expect(ok("issue-finding-status", failing)).toBe(true);
    for (const result of ["NOT_FOUND", "NOT_EVALUATED"])
      expect(ok("issue-finding-status", { ...failing, latest: { runId: latest.runId, state: "PARTIAL", completedAt: latest.completedAt, result } })).toBe(true);
  });
  it.each([
    ["unknown result", { ...failing, latest: { ...latest, result: "FIXED" } }],
    ["missing latest", Object.fromEntries(Object.entries(unseen).filter(([k]) => k !== "latest"))],
    ["extra property", { ...unseen, extra: 1 }],
    ["extra latest property", { ...failing, latest: { ...latest, extra: 1 } }],
    ["unknown run state", { ...failing, latest: { ...latest, state: "DONE" } }],
    ["missing originRunId", Object.fromEntries(Object.entries(unseen).filter(([k]) => k !== "originRunId"))],
  ])("rejects %s", (_n, v) => expect(ok("issue-finding-status", v)).toBe(false));
});

describe("getIssueFindingStatus bridge method", () => {
  it("is a non-mutation shaped like getIssue", () => {
    const e = BRIDGE_REGISTRY["shared.getIssueFindingStatus"];
    expect(e.mutation).toBe(false);
    expect(e.operationId).toBe("getIssueFindingStatus");
    expect(e.route).toBe("GET /projects/{projectId}/issues/{issueId}/finding-status");
    expect(e.phase).toBe("P3");
  });
});

describe("packaged expected-invalid finding-link examples", () => {
  it("are registered and rejected", () => {
    const index = read("index.json") as unknown as { schema: string; example: string; purpose: string; expect?: string }[];
    for (const [schema, file] of [
      ["issue-create", "issue-create-duplicate-reason-invalid.json"],
      ["issue-finding-status", "issue-finding-status-invalid.json"],
    ] as const) {
      const entry = index.find((e) => e.example === file);
      expect(entry?.schema).toBe(`../schemas/${schema}.json`);
      expect(entry?.purpose).toBe("SYNTHETIC_NEGATIVE_FIXTURE_MUST_BE_REJECTED");
      expect(entry?.expect).toBe("invalid");
      expect(ok(schema, read(file))).toBe(false);
    }
  });
});
