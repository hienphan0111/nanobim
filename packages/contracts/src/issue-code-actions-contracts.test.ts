import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CONTRACTS_DIR, validate } from "./index.js";

type Rec = Record<string, unknown>;
const read = (name: string): Rec =>
  JSON.parse(readFileSync(join(CONTRACTS_DIR, "examples", name), "utf8")) as Rec;
const ok = (schema: string, v: unknown) => validate(schema, v).ok;
const uuid = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`;

describe("issue code, allowedActions, attachmentRevisionIds", () => {
  const issue = read("issue.json");
  it("accepts the packaged positive examples", () => {
    expect(ok("issue", issue)).toBe(true);
    expect(ok("issue", read("issue-with-actions.json"))).toBe(true);
  });
  it.each([
    ["ISS-0", { code: "ISS-0" }],
    ["iss-1", { code: "iss-1" }],
    ["leading zero", { code: "ISS-01" }],
    ["unknown action", { allowedActions: ["DELETE"] }],
    ["duplicate action", { allowedActions: ["START", "START"] }],
    ["duplicate attachment", { attachmentRevisionIds: [uuid(1), uuid(1)] }],
    ["11 attachments", { attachmentRevisionIds: Array.from({ length: 11 }, (_, i) => uuid(i + 1)) }],
    ["unknown property", { extra: 1 }],
  ])("rejects %s", (_n, patch) => expect(ok("issue", { ...issue, ...patch })).toBe(false));
  it.each(["code", "allowedActions", "attachmentRevisionIds"])("requires %s", (key) => {
    const { [key]: _drop, ...rest } = issue;
    expect(ok("issue", rest)).toBe(false);
  });
  it("accepts all six actions and 10 attachments", () => {
    const all = ["TRIAGE", "START", "SUBMIT", "VERIFY_CLOSE", "REOPEN", "REASSIGN"];
    const ten = Array.from({ length: 10 }, (_, i) => uuid(i + 1));
    expect(ok("issue", { ...issue, allowedActions: all, attachmentRevisionIds: ten })).toBe(true);
  });
});

describe("issue-create attachmentRevisionIds", () => {
  const base = read("issue-create.json");
  it("accepts 0 and 10, and omission", () => {
    expect(ok("issue-create", base)).toBe(true);
    expect(ok("issue-create", read("issue-create-no-attachments.json"))).toBe(true);
    expect(ok("issue-create", read("issue-create-10-attachments.json"))).toBe(true);
  });
  it("rejects 11, duplicates and non-uuid", () => {
    expect(ok("issue-create", { ...base, attachmentRevisionIds: Array.from({ length: 11 }, (_, i) => uuid(i + 1)) })).toBe(false);
    expect(ok("issue-create", { ...base, attachmentRevisionIds: [uuid(1), uuid(1)] })).toBe(false);
    expect(ok("issue-create", { ...base, attachmentRevisionIds: ["x"] })).toBe(false);
  });
});

describe("membership displayName", () => {
  const m = read("membership.json");
  it("requires displayName and accepts the empty string", () => {
    expect(ok("membership", m)).toBe(true);
    expect(ok("membership", { ...m, displayName: "" })).toBe(true);
    const { displayName: _d, ...rest } = m;
    expect(ok("membership", rest)).toBe(false);
    expect(ok("membership", { ...m, displayName: 1 })).toBe(false);
  });
});

describe("notification type and issue snapshot", () => {
  const n = read("notification.json");
  it.each(["issue.assigned", "issue.submitted", "issue.closed", "issue.reopened", "issue.commented", "issue.unassigned"])("accepts %s", (type) =>
    expect(ok("notification", { ...n, type })).toBe(true));
  it("rejects the legacy dev-mock type and bad snapshots; issueCode/issueTitle are optional", () => {
    expect(ok("notification", { ...n, type: "ISSUE_TRANSITIONED" })).toBe(false);
    expect(ok("notification", read("notification-issue-submitted.json"))).toBe(true);
    expect(ok("notification", read("notification-issue-unassigned.json"))).toBe(true);
    expect(ok("notification", { ...n, issueCode: "ISS-12", issueTitle: "t" })).toBe(true);
    expect(ok("notification", { ...n, issueCode: "ISS-0" })).toBe(false);
    expect(ok("notification", { ...n, issueTitle: "" })).toBe(false);
    expect(ok("notification", { ...n, issueTitle: "x".repeat(201) })).toBe(false);
  });
});

describe("bridge issue filters", () => {
  const bridge = JSON.parse(readFileSync(join(CONTRACTS_DIR, "desktop-bridge.json"), "utf8")) as { entries: { method: string; payloadSchema: Rec }[] };
  it.each(["shared.listIssues", "shared.getIssueCounts", "assets.exportIssues"])("%s declares sourceKind and open", (method) => {
    const e = bridge.entries.find((x) => x.method === method)!;
    const q = (e.payloadSchema["properties"] as Rec)["query"] as { properties: Rec; additionalProperties: boolean };
    expect(Object.keys(q.properties)).toEqual(expect.arrayContaining(["sourceKind", "open"]));
    expect((q.properties["open"] as Rec)["type"]).toBe("boolean");
    expect((q.properties["sourceKind"] as Rec)["enum"]).toEqual(["MODEL", "DOCUMENT", "GENERAL"]);
    expect(q.additionalProperties).toBe(false);
  });
});
