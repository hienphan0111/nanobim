import { describe, expect, it } from "vitest";
import { createEtagStore, resolveConflict } from "./conditional-mutation.js";

describe("etag store", () => {
  it("echoes the last ETag byte for byte", () => {
    const s = createEtagStore();
    expect(s.ifMatchFor("i1")).toBeUndefined();
    s.rememberEtag({ resource: "i1", headers: { ETag: 'W/"abc"' } });
    s.rememberEtag({ resource: "i2", headers: { etag: '"h2"' } });
    expect(s.ifMatchFor("i1")).toEqual({ "If-Match": 'W/"abc"' });
    s.rememberEtag({ resource: "i1", headers: { etag: '"x y"' } });
    expect(s.ifMatchFor("i1")).toEqual({ "If-Match": '"x y"' });
    expect(s.ifMatchFor("i2")).toEqual({ "If-Match": '"h2"' });
  });
  it("ignores responses without an ETag", () => {
    const s = createEtagStore();
    s.rememberEtag({ resource: "i1", headers: { ETag: '"a"' } });
    s.rememberEtag({ resource: "i1", headers: {} });
    expect(s.ifMatchFor("i1")).toEqual({ "If-Match": '"a"' });
  });
});

describe("resolveConflict", () => {
  const base = { title: "a", status: "OPEN", assigneeId: "u1" };
  it("different fields: no conflict, markers per side", () => {
    const r = resolveConflict({ ...base, title: "b" }, base, { ...base, status: "TRIAGED" });
    expect(r.kind).toBe("NO_CONFLICT");
    expect(r.fields.map((f) => [f.field, f.changedBy])).toEqual([
      ["title", "local"],
      ["status", "server"],
    ]);
  });
  it("same field, different values: conflict marked both, no winner", () => {
    const r = resolveConflict({ ...base, title: "b" }, base, { ...base, title: "c" });
    expect(r.kind).toBe("CONFLICT");
    expect(r.fields).toEqual([{ field: "title", changedBy: "both", base: "a", local: "b", server: "c" }]);
  });
  it("same field changed identically is not a conflict", () => {
    const r = resolveConflict({ ...base, title: "b" }, base, { ...base, title: "b" });
    expect(r).toEqual({ kind: "NO_CONFLICT", fields: [] });
  });
  it("nested values compare structurally, ignoring key order", () => {
    const withSource = { ...base, source: { kind: "MODEL", snapshotId: "s1" } };
    const reordered = { ...base, source: { snapshotId: "s1", kind: "MODEL" } };
    const r = resolveConflict(reordered, withSource, { ...withSource, source: { kind: "MODEL", snapshotId: "s2" } });
    expect(r.kind).toBe("NO_CONFLICT");
    expect(r.fields.map((f) => [f.field, f.changedBy])).toEqual([["source", "server"]]);
  });
});
