import { describe, expect, it } from "vitest";
import { buildIssueQuery, isOverdue } from "./views.js";

const ctx = { userId: "u1" };

describe("buildIssueQuery", () => {
  it("ALL adds no constraint", () => {
    expect(buildIssueQuery("ALL", { severity: "HIGH" }, ctx)).toEqual({ ok: true, query: { severity: "HIGH" } });
  });
  it("MINE sets assigneeId and rejects a conflicting assignee filter", () => {
    expect(buildIssueQuery("MINE", { status: "OPEN" }, ctx)).toEqual({
      ok: true,
      query: { status: "OPEN", assigneeId: "u1" },
    });
    expect(buildIssueQuery("MINE", { assigneeId: "u2" }, ctx)).toEqual({ ok: false, code: "VIEW_CONFLICT" });
  });
  it("CREATED and AWAITING_MY_REVIEW are unsupported", () => {
    expect(buildIssueQuery("CREATED", {}, ctx)).toEqual({ ok: false, code: "VIEW_NOT_SUPPORTED" });
    expect(buildIssueQuery("AWAITING_MY_REVIEW", {}, ctx)).toEqual({ ok: false, code: "VIEW_NOT_SUPPORTED" });
  });
  it("trims q, drops blank q, rejects > 200 chars", () => {
    expect(buildIssueQuery("ALL", { q: "  wall  " }, ctx)).toEqual({ ok: true, query: { q: "wall" } });
    expect(buildIssueQuery("ALL", { q: "   " }, ctx)).toEqual({ ok: true, query: {} });
    expect(buildIssueQuery("ALL", { q: "a".repeat(200) }, ctx).ok).toBe(true);
    expect(buildIssueQuery("ALL", { q: "a".repeat(201) }, ctx)).toEqual({ ok: false, code: "SEARCH_TOO_LONG" });
  });
  it("passes q verbatim as data", () => {
    expect(buildIssueQuery("ALL", { q: ".*[a" }, ctx)).toEqual({ ok: true, query: { q: ".*[a" } });
  });
});

describe("isOverdue", () => {
  const issue = { status: "OPEN", dueDate: "2026-10-17" };
  const hcm = "Asia/Ho_Chi_Minh";
  it("is not overdue at 23:30 local on the due date, overdue from 00:00 next day", () => {
    expect(isOverdue(issue, new Date("2026-10-17T16:30:00Z"), hcm)).toBe(false);
    expect(isOverdue(issue, new Date("2026-10-17T17:00:00Z"), hcm)).toBe(true);
  });
  it("follows the project timezone, not the viewer's", () => {
    const now = new Date("2026-10-17T17:00:00Z"); // 18 Oct in HCM, 17 Oct in LA
    expect(isOverdue(issue, now, hcm)).toBe(true);
    expect(isOverdue(issue, now, "America/Los_Angeles")).toBe(false);
  });
  it("never flags CLOSED or undated issues", () => {
    const late = new Date("2027-01-01T00:00:00Z");
    expect(isOverdue({ status: "CLOSED", dueDate: "2026-10-17" }, late, hcm)).toBe(false);
    expect(isOverdue({ status: "OPEN", dueDate: null }, late, hcm)).toBe(false);
  });
});
