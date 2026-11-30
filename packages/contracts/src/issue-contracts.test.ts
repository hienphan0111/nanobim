import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BRIDGE_REGISTRY } from "./generated/bridge-registry.js";
import { CONTRACTS_DIR, validate } from "./index.js";

type Rec = Record<string, unknown>;
const read = (name: string): Rec =>
  JSON.parse(readFileSync(join(CONTRACTS_DIR, "examples", name), "utf8")) as Rec;
const ok = (schema: string, v: unknown) => validate(schema, v).ok;

const legacy = read("issue.json");
const extended = read("issue-extended.json");

describe("issue DTO", () => {
  it("still accepts the legacy 9-field payload", () => {
    expect(ok("issue", legacy)).toBe(true);
  });
  it("accepts the extended payload, with null dueDate/createdBy", () => {
    expect(ok("issue", extended)).toBe(true);
    expect(ok("issue", { ...extended, dueDate: null, createdBy: null })).toBe(true);
  });
  it.each([
    ["unknown property", { ...extended, extra: 1 }],
    ["unknown severity", { ...extended, severity: "BLOCKER" }],
    ["description over 10000", { ...extended, description: "x".repeat(10001) }],
    ["non-date dueDate", { ...extended, dueDate: "15/12/2026" }],
  ])("rejects %s", (_n, v) => expect(ok("issue", v)).toBe(false));
});

describe("issue-update", () => {
  it("accepts partial patches including a null dueDate", () => {
    expect(ok("issue-update", { dueDate: null })).toBe(true);
    expect(ok("issue-update", read("issue-update.json"))).toBe(true);
    expect(ok("issue-update", { title: "x".repeat(200), description: "y".repeat(10000), severity: "LOW" })).toBe(true);
  });
  it.each([
    ["empty object", {}],
    ["assigneeId", { assigneeId: "00000000-0000-4000-8000-000000000003" }],
    ["status", { status: "CLOSED" }],
    ["empty title", { title: "" }],
    ["201-char title", { title: "x".repeat(201) }],
    ["10001-char description", { description: "x".repeat(10001) }],
    ["unknown severity", { severity: "BLOCKER" }],
  ])("rejects %s", (_n, v) => expect(ok("issue-update", v)).toBe(false));
});

describe("issue-counts", () => {
  const counts = read("issue-counts.json");
  it("accepts the example", () => expect(ok("issue-counts", counts)).toBe(true));
  it.each([
    ["negative", { ...counts, open: -1 }],
    ["missing overdue", Object.fromEntries(Object.entries(counts).filter(([k]) => k !== "overdue"))],
    ["missing asOf", Object.fromEntries(Object.entries(counts).filter(([k]) => k !== "asOf"))],
    ["fractional", { ...counts, assignedToMe: 1.5 }],
    ["extra", { ...counts, total: 1 }],
  ])("rejects %s", (_n, v) => expect(ok("issue-counts", v)).toBe(false));
});

describe("issue bridge methods", () => {
  it("registers updateIssue as a mutation, counts as a read and the CSV export", () => {
    expect(BRIDGE_REGISTRY["shared.updateIssue"].mutation).toBe(true);
    expect(BRIDGE_REGISTRY["shared.getIssueCounts"].mutation).toBe(false);
    expect(BRIDGE_REGISTRY["assets.exportIssues"].mutation).toBe(false);
  });
  it("accepts the bridge command and result examples", () => {
    for (const n of ["desktop-command-update-issue.json", "desktop-command-export-issues.json", "desktop-command-get-issue-counts.json"])
      expect(ok("desktop-command", read(n))).toBe(true);
    expect(ok("desktop-result", read("desktop-result-export-issues.json"))).toBe(true);
  });
  it("rejects updateIssue without If-Match or with an empty body", () => {
    const cmd = read("desktop-command-update-issue.json") as { payload: { header: Rec; body: Rec } };
    const noMatch = { ...cmd, payload: { ...cmd.payload, header: { "Idempotency-Key": cmd.payload.header["Idempotency-Key"] } } };
    expect(ok("desktop-command", noMatch)).toBe(false);
    expect(ok("desktop-command", { ...cmd, payload: { ...cmd.payload, body: {} } })).toBe(false);
  });
});

describe("packaged expected-invalid examples", () => {
  it("are registered in examples/index.json and rejected by their schema", () => {
    const index = read("index.json") as unknown as { schema: string; example: string; expect?: string }[];
    const cases: [string, string][] = [
      ["issue-update", "issue-update-empty-invalid.json"],
      ["issue-update", "issue-update-assignee-invalid.json"],
      ["issue-counts", "issue-counts-negative-invalid.json"],
    ];
    for (const [schema, file] of cases) {
      const entry = index.find((e) => e.example === file);
      expect(entry?.schema).toBe(`../schemas/${schema}.json`);
      expect(entry?.expect).toBe("invalid");
      expect(ok(schema, read(file))).toBe(false);
    }
  });
});
