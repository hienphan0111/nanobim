import { describe, expect, it } from "vitest";
import { canCreateIssueFromFinding, confirmIssueCreation } from "./issue-from-finding.js";

const ok = { status: "FAIL" as const, issueId: null, evidenceRevisionIds: ["e1"] };
const live = { dataSource: "LIVE" as const, sourceAvailable: true };

describe("canCreateIssueFromFinding", () => {
  it("allows a failing finding with evidence", () => {
    expect(canCreateIssueFromFinding(ok, live)).toEqual({ ok: true });
  });
  it("warns, not blocks, when already linked", () => {
    const r = canCreateIssueFromFinding({ ...ok, issueId: "i1" }, live);
    expect(r).toEqual({ ok: true, warn: "ALREADY_LINKED", requiresReason: true });
    expect(confirmIssueCreation(r)).toEqual({ ok: false, reason: "REASON_REQUIRED" });
    expect(confirmIssueCreation(r, "   ")).toEqual({ ok: false, reason: "REASON_REQUIRED" });
    expect(confirmIssueCreation(r, " second pass ")).toEqual({ ok: true, reason: "second pass" });
  });
  it("blocks non-failures and missing evidence", () => {
    expect(canCreateIssueFromFinding({ ...ok, status: "PASS" }, live)).toEqual({ ok: false, reason: "NOT_A_FAILURE" });
    expect(canCreateIssueFromFinding({ ...ok, evidenceRevisionIds: [] }, live)).toEqual({
      ok: false,
      reason: "NO_EVIDENCE",
    });
  });
  it("hard-blocks DEMO and unavailable sources, even when linked", () => {
    const linked = { ...ok, issueId: "i1" };
    expect(canCreateIssueFromFinding(linked, { dataSource: "DEMO", sourceAvailable: true })).toEqual({
      ok: false,
      reason: "DEMO_DATA",
    });
    const blocked = canCreateIssueFromFinding(ok, { dataSource: "LIVE", sourceAvailable: false });
    expect(blocked).toEqual({ ok: false, reason: "SOURCE_UNAVAILABLE" });
    expect(confirmIssueCreation(blocked, "reason")).toEqual({ ok: false, reason: "SOURCE_UNAVAILABLE" });
  });
});
