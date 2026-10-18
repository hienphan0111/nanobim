import { describe, expect, it } from "vitest";
import {
  initialProjectListState,
  ProjectListValidationError,
  nextProjectPage,
  setProjectFilter,
  setProjectPageSize,
  toListProjectsPayload,
  validateProjectListState,
} from "./list-query.js";

describe("project list query", () => {
  const s0 = initialProjectListState();

  it("initial state maps to limit 50 only", () => {
    expect(toListProjectsPayload(s0)).toEqual({ query: { limit: 50 } });
  });

  it("clamps limits like table-core (limit 0 -> 1, 101 -> 100) rather than rejecting", () => {
    expect(toListProjectsPayload(setProjectPageSize(s0, 0)).query.limit).toBe(1);
    expect(toListProjectsPayload(setProjectPageSize(s0, 101)).query.limit).toBe(100);
  });

  it("changing a filter or page size drops the cursor", () => {
    const paged = nextProjectPage(s0, "c1");
    expect(toListProjectsPayload(paged).query.cursor).toBe("c1");
    expect(toListProjectsPayload(setProjectFilter(paged, "q", "abc")).query.cursor).toBeUndefined();
    expect(toListProjectsPayload(setProjectPageSize(paged, 10)).query.cursor).toBeUndefined();
  });

  it("null nextCursor ends paging without wrapping", () => {
    const paged = nextProjectPage(s0, "c1");
    expect(nextProjectPage(paged, null)).toBe(paged);
  });

  it("trims q, omits empty filters, passes free strings through", () => {
    let s = setProjectFilter(s0, "q", "  abc ");
    s = setProjectFilter(s, "status", "ACTIVE");
    s = setProjectFilter(s, "discipline", "");
    s = setProjectFilter(s, "memberOnly", true);
    expect(toListProjectsPayload(s)).toEqual({ query: { limit: 50, q: "abc", status: "ACTIVE", memberOnly: true } });
    expect(toListProjectsPayload(setProjectFilter(s, "q", "   ")).query.q).toBeUndefined();
  });

  it("counts Unicode code points like the query contract", () => {
    const s = setProjectFilter(s0, "q", "😀".repeat(200));
    expect(validateProjectListState(s)).toEqual([]);
    expect(toListProjectsPayload(s).query.q).toBe("😀".repeat(200));
    expect(validateProjectListState(setProjectFilter(s0, "q", "😀".repeat(201)))).toEqual([{ path: "/query/q", code: "maxLength" }]);
  });

  it("reports q over 200 chars without truncating", () => {
    const s = setProjectFilter(s0, "q", "x".repeat(201));
    expect(validateProjectListState(s)).toEqual([{ path: "/query/q", code: "maxLength" }]);
    expect(s.filters.q).toHaveLength(201);
    expect(() => toListProjectsPayload(s)).toThrow(ProjectListValidationError);
    expect(() => toListProjectsPayload(s)).toThrow(expect.objectContaining({ errors: [{ path: "/query/q", code: "maxLength" }] }));
    expect(validateProjectListState(setProjectFilter(s0, "q", "x".repeat(200)))).toEqual([]);
  });
});
