import { describe, expect, expectTypeOf, it, vi } from "vitest";
import type { BridgeCommandPayload } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { buildIssueQuery, isOverdue } from "./views.js";

const ctx = { userId: "u1" };

describe("robustness", () => {
  it("isOverdue returns false for an invalid time zone", () => {
    const issue = { status: "OPEN" as const, dueDate: "2020-01-01" };
    expect(isOverdue(issue, new Date("2026-01-01T00:00:00Z"), "")).toBe(false);
    expect(isOverdue(issue, new Date("2026-01-01T00:00:00Z"), "Asia/Saigon_Bad")).toBe(false);
  });
  it("buildIssueQuery ignores a non-string q", () => {
    const filters = { q: ["a"] } as unknown as Parameters<typeof buildIssueQuery>[1];
    expect(buildIssueQuery("ALL", filters, ctx)).toEqual({ ok: true, query: {} });
  });
});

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
  it("preserves combined server filters, including overdue=false, in MINE", () => {
    const filters = {
      q: "  wall  ", status: "OPEN", discipline: "ARC", severity: "HIGH",
      overdue: false, sourceRevisionId: "source1", assigneeId: ctx.userId,
    } as const;
    const result = buildIssueQuery("MINE", filters, ctx);
    expect(result).toEqual({ ok: true, query: { ...filters, q: "wall" } });
    if (result.ok) {
      expectTypeOf(result.query).toExtend<NonNullable<BridgeCommandPayload<"shared.listIssues">["query"]>>();
    }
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
  it("compares calendar dates even when Intl uses month-first formatting", () => {
    const DateTimeFormat = Intl.DateTimeFormat;
    const formatter = vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (_locale, options) {
      return new DateTimeFormat("en-US", options);
    });
    try {
      expect(isOverdue(issue, new Date("2026-10-17T16:30:00Z"), hcm)).toBe(false);
      expect(isOverdue(issue, new Date("2026-10-17T17:00:00Z"), hcm)).toBe(true);
      expect(isOverdue({ status: "OPEN", dueDate: "2026-12-31" }, new Date("2026-12-31T17:00:00Z"), hcm)).toBe(true);
    } finally {
      formatter.mockRestore();
    }
  });
});
