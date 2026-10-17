import { describe, expect, it } from "vitest";
import { validateIssueCreate } from "./create.js";

const id = (n: number) => `11111111-1111-4111-8111-${String(n).padStart(12, "0")}`;
const base = {
  title: "Crack in slab",
  description: "Seen on level 2",
  severity: "HIGH",
  assigneeId: id(1),
};
const model = { kind: "MODEL", snapshotId: id(2), bindingId: id(3) };
const doc = { kind: "DOCUMENT", documentRevisionId: id(4), pageIndex: 1 };

function errorsOf(input: unknown) {
  const r = validateIssueCreate(input);
  if (r.ok) throw new Error("expected failure");
  return r.errors;
}

describe("validateIssueCreate", () => {
  it("accepts MODEL, DOCUMENT and GENERAL sources", () => {
    for (const source of [model, doc, { kind: "GENERAL" }]) {
      expect(validateIssueCreate({ ...base, source })).toEqual({ ok: true, value: { ...base, source } });
    }
  });

  it("rejects MODEL missing snapshotId/bindingId with pointers", () => {
    expect(errorsOf({ ...base, source: { kind: "MODEL" } })).toEqual([
      { path: "/source/snapshotId", code: "required" },
      { path: "/source/bindingId", code: "required" },
    ]);
  });

  it("rejects DOCUMENT missing documentRevisionId/pageIndex", () => {
    expect(errorsOf({ ...base, source: { kind: "DOCUMENT" } })).toEqual([
      { path: "/source/documentRevisionId", code: "required" },
      { path: "/source/pageIndex", code: "required" },
    ]);
  });

  it("rejects cross-kind fields", () => {
    expect(errorsOf({ ...base, source: { ...doc, snapshotId: id(2) } })).toEqual([
      { path: "/source/snapshotId", code: "crossKind" },
    ]);
    expect(errorsOf({ ...base, source: { ...model, pageIndex: 1 } })).toEqual([
      { path: "/source/pageIndex", code: "crossKind" },
    ]);
    expect(errorsOf({ ...base, source: { kind: "GENERAL", bindingId: id(3) } })).toEqual([
      { path: "/source/bindingId", code: "crossKind" },
    ]);
  });

  it("enforces title and description limits", () => {
    const source = { kind: "GENERAL" };
    expect(validateIssueCreate({ ...base, source, title: "a".repeat(200) }).ok).toBe(true);
    expect(errorsOf({ ...base, source, title: "" })[0]?.path).toBe("/title");
    expect(errorsOf({ ...base, source, title: "a".repeat(201) })[0]?.path).toBe("/title");
    expect(validateIssueCreate({ ...base, source, description: "a".repeat(10_000) }).ok).toBe(true);
    expect(errorsOf({ ...base, source, description: "a".repeat(10_001) })[0]?.path).toBe("/description");
  });

  it("returns schema errors for non-object input", () => {
    expect(errorsOf(null).length).toBeGreaterThan(0);
  });
});
