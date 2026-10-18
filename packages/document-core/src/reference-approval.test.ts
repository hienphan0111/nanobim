import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  buildReferenceApprovalRequest,
  canShowApproveActions,
  knowledgeBadge,
} from "./reference-approval.js";

const id = "3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b";
const build = (o: Record<string, string> = {}) =>
  buildReferenceApprovalRequest({ decision: "APPROVE", revisionId: id, note: "  ok  ", ...o });

describe("buildReferenceApprovalRequest", () => {
  it("accepts a valid request and trims the note", () => {
    expect(build()).toEqual({ ok: true, body: { decision: "APPROVE", revisionId: id, note: "ok" } });
  });
  it.each([
    ["note", { note: "   " }],
    ["revisionId", { revisionId: "nope" }],
    ["decision", { decision: "SUBMIT" }],
  ])("rejects bad %s with a field error", (field, o) => {
    const r = build(o);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.some((e) => e.path === `/${field}`)).toBe(true);
  });
});

describe("reference state display", () => {
  const states = ["DRAFT", "IN_REVIEW", "APPROVED_ACTIVE", "SUPERSEDED", "ARCHIVED"];
  it("shows approve actions only for IN_REVIEW", () => {
    expect(states.filter((state) => canShowApproveActions({ state }))).toEqual(["IN_REVIEW"]);
  });
  it("is published only for APPROVED_ACTIVE", () => {
    expect(states.filter((state) => knowledgeBadge({ state }) === "published")).toEqual(["APPROVED_ACTIVE"]);
  });
  it("has no node: import", () => {
    const src = readFileSync(new URL("./reference-approval.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/node:/);
  });
});
