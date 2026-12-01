import { readFileSync } from "node:fs";
import { join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { CONTRACTS_DIR } from "@mach-bim/contracts";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import type { BridgeCommandPayload } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import {
  BOARD_STATUS_ORDER,
  buildBoardColumnQuery,
  buildIssueCountsQuery,
  buildIssueQuery,
  isOverdue,
  toExportQuery,
} from "./views.js";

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
  it("MINE rejects a missing userId instead of building an invalid assignee query", () => {
    for (const context of [{}, { userId: "" }, { userId: null }]) {
      expect(buildIssueQuery("MINE", {}, context)).toEqual({ ok: false, code: "VIEW_NOT_SUPPORTED" });
      expect(buildIssueQuery("MINE", { assigneeId: "u2" }, context)).toEqual({ ok: false, code: "VIEW_NOT_SUPPORTED" });
      expect(buildIssueQuery("ALL", {}, context)).toEqual({ ok: true, query: {} });
    }
  });
  it("CREATED maps to createdBy and AWAITING_MY_REVIEW to awaitingMyReview", () => {
    expect(buildIssueQuery("CREATED", { status: "OPEN" }, ctx)).toEqual({
      ok: true,
      query: { status: "OPEN", createdBy: "u1" },
    });
    expect(buildIssueQuery("AWAITING_MY_REVIEW", { severity: "HIGH" }, ctx)).toEqual({
      ok: true,
      query: { severity: "HIGH", awaitingMyReview: true },
    });
  });
  it("CREATED and AWAITING_MY_REVIEW need a userId", () => {
    for (const view of ["CREATED", "AWAITING_MY_REVIEW"] as const) {
      expect(buildIssueQuery(view, {}, { userId: "" })).toEqual({ ok: false, code: "VIEW_NOT_SUPPORTED" });
      expect(buildIssueQuery(view, {}, {})).toEqual({ ok: false, code: "VIEW_NOT_SUPPORTED" });
      expect(buildIssueQuery(view, {}, { userId: null })).toEqual({ ok: false, code: "VIEW_NOT_SUPPORTED" });
    }
  });
  it("built queries and the export query validate against the generated contracts", () => {
    const bridge = JSON.parse(readFileSync(join(CONTRACTS_DIR, "desktop-bridge.bundled.json"), "utf8")) as {
      entries: { method: string; payloadSchema: object }[];
    };
    const ajv = new Ajv2020({ strict: false });
    addFormats(ajv);
    const compile = (method: string) => {
      const entry = bridge.entries.find((e) => e.method === method);
      if (!entry) throw new Error(`Missing bridge entry: ${method}`);
      return ajv.compile(entry.payloadSchema);
    };
    const PID = "11111111-1111-4111-8111-111111111111";
    const UID = "22222222-2222-4222-8222-222222222222";
    const list = compile("shared.listIssues");
    const exp = compile("assets.exportIssues");
    for (const view of ["ALL", "MINE", "CREATED", "AWAITING_MY_REVIEW"] as const) {
      const built = buildIssueQuery(view, { q: "wall", overdue: false }, { userId: UID });
      if (!built.ok) throw new Error("expected ok");
      const paged = { ...built.query, cursor: "c1", limit: 25 };
      expect(list({ path: { projectId: PID }, query: paged })).toBe(true);
      const exported = toExportQuery(paged);
      expect(exported).not.toHaveProperty("cursor");
      expect(exported).not.toHaveProperty("limit");
      expect(exported).toEqual(built.query);
      expect(exp({ projectId: PID, query: exported })).toBe(true);
    }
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

describe("new filters, counts and board queries", () => {
  const combos = [undefined, "MODEL", "GENERAL"].flatMap((sourceKind) =>
    [undefined, true, false].map((open) => ({
      ...(sourceKind ? { sourceKind: sourceKind as "MODEL" | "GENERAL" } : {}),
      ...(open === undefined ? {} : { open }),
    })));
  it("list and export differ only in paging and carry sourceKind and open", () => {
    for (const f of combos) {
      const r = buildIssueQuery("ALL", f, {});
      if (!r.ok) throw new Error("expected ok");
      expect(r.query.sourceKind).toBe(f.sourceKind);
      expect(r.query.open).toBe(f.open);
      expect(toExportQuery({ ...r.query, cursor: "x", limit: 5 })).toEqual(r.query);
    }
  });
  it("counts carry the same sourceKind and open, and only the filters getIssueCounts accepts", () => {
    for (const f of combos) {
      const r = buildIssueQuery("ALL", f, {});
      if (!r.ok) throw new Error("expected ok");
      expect(buildIssueCountsQuery(f)).toEqual(r.query);
      expect(buildIssueCountsQuery({ ...f, q: "a", status: "OPEN", assigneeId: "u1", overdue: true })).toEqual(r.query);
    }
  });
  it("board column carries status and user filters", () => {
    for (const s of BOARD_STATUS_ORDER) {
      const r = buildBoardColumnQuery({ q: "a", sourceKind: "MODEL" }, "ALL", s);
      expect(r).toEqual({ ok: true, query: { q: "a", sourceKind: "MODEL", status: s } });
    }
  });
  it("status filter leaves only its own column", () => {
    const results = BOARD_STATUS_ORDER.map((s) => buildBoardColumnQuery({ status: "CLOSED" }, "ALL", s));
    expect(results.filter((r) => !("empty" in r))).toHaveLength(1);
    expect(buildBoardColumnQuery({ status: "CLOSED" }, "ALL", "CLOSED")).toMatchObject({ ok: true, query: { status: "CLOSED" } });
  });
  it("open filter empties the contradicting columns", () => {
    expect(buildBoardColumnQuery({ open: true }, "ALL", "CLOSED")).toEqual({ ok: true, empty: true });
    expect(buildBoardColumnQuery({ open: false }, "ALL", "OPEN")).toEqual({ ok: true, empty: true });
  });
});
