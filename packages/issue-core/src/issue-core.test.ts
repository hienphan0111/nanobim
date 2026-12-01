import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildTransitionRequest, describeTransitionError } from "./index.js";

const ISSUE = "11111111-1111-4111-8111-111111111111";
const EV = "22222222-2222-4222-8222-222222222222";

describe("buildTransitionRequest", () => {
  it("accepts a request valid per issue-transition.json", () => {
    const r = buildTransitionRequest(ISSUE, "SUBMIT", { note: "done", evidenceRevisionIds: [EV] });
    expect(r).toEqual({
      ok: true,
      request: {
        issueId: ISSUE,
        body: { action: "SUBMIT", note: "done", evidenceRevisionIds: [EV] },
      },
    });
  });

  it("returns field errors with JSON pointers", () => {
    const r = buildTransitionRequest(ISSUE, "SUBMIT", { note: "x", evidenceRevisionIds: ["nope"] });
    expect(r).toEqual({ ok: false, errors: [{ path: "/evidenceRevisionIds/0", code: "format" }] });
  });

  it("reports missing required fields and unknown actions", () => {
    const r = buildTransitionRequest(ISSUE, "EXPLODE", {});
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const paths = r.errors.map((e) => e.path);
    expect(paths).toContain("/action");
    expect(paths).toContain("/note");
    expect(paths).toContain("/evidenceRevisionIds");
  });
});

describe("describeTransitionError", () => {
  const error = { code: "ISSUE_TRANSITION_CONFLICT", message: "m", retryable: false };

  it("maps 409 to a stable key and keeps the server code", () => {
    expect(describeTransitionError({ statusCode: 409, error })).toEqual({
      messageKey: "issue.transition.conflict",
      code: "ISSUE_TRANSITION_CONFLICT",
      fieldErrors: [],
    });
  });

  it("maps 403 and 422, passing field errors through", () => {
    expect(describeTransitionError({ statusCode: 403, error }).messageKey).toBe(
      "issue.transition.forbidden",
    );
    const fieldErrors = [{ path: "/note", code: "required", message: "note required" }];
    const d = describeTransitionError({ statusCode: 422, error: { ...error, fieldErrors } });
    expect(d.messageKey).toBe("issue.transition.invalid");
    expect(d.fieldErrors).toEqual(fieldErrors);
  });

  it("falls back for other statuses", () => {
    expect(describeTransitionError({ statusCode: 500, error }).messageKey).toBe(
      "issue.transition.failed",
    );
  });
});

describe("no client-side transition policy", () => {
  it("source has no status names or permission checks", () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const src = readdirSync(dir)
      .filter((f) => f.startsWith("transition-") && !f.endsWith(".test.ts"))
      .map((f) => readFileSync(join(dir, f), "utf8"))
      .join("\n");
    expect(src).not.toMatch(/\b(OPEN|TRIAGED|IN_PROGRESS|RESOLVED_PENDING_CHECK|CLOSED|REOPENED)\b/);
    expect(src).not.toMatch(/issue\.(manage|verify)|member\.write/);
  });
});

import { buildTransitionRequest as build, mapServerPointer, transitionFormSpec } from "./transition-request.js";

describe("transition form checks", () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const id2 = "22222222-2222-4222-8222-222222222222";
  const paths = (r: ReturnType<typeof build>) => (r.ok ? [] : r.errors.map((e) => e.path));
  it("TRIAGE/START accept an empty note", () => {
    expect(build("i", "START", { note: "" }).ok).toBe(true);
    expect(build("i", "TRIAGE", {}).ok).toBe(true);
  });
  it("SUBMIT needs note and evidence", () => {
    expect(paths(build("i", "SUBMIT", { note: "  ", evidenceRevisionIds: [id] }))).toEqual(["/note"]);
    expect(paths(build("i", "SUBMIT", { note: "x" }))).toEqual(["/evidenceRevisionIds"]);
    expect(build("i", "SUBMIT", { note: "x", evidenceRevisionIds: [id] }).ok).toBe(true);
  });
  it("VERIFY_CLOSE accepts a repair id instead of evidence", () => {
    expect(paths(build("i", "VERIFY_CLOSE", { note: "x" }))).toEqual(["/evidenceRevisionIds"]);
    expect(build("i", "VERIFY_CLOSE", { note: "x", repairRevisionId: id }).ok).toBe(true);
  });
  it("REOPEN and REASSIGN need a reason; REASSIGN needs a different assignee", () => {
    expect(paths(build("i", "REOPEN", { note: " " }))).toEqual(["/note"]);
    expect(paths(build("i", "REASSIGN", { note: "x" }))).toEqual(["/newAssigneeId"]);
    expect(paths(build("i", "REASSIGN", { note: "x", newAssigneeId: id }, { currentAssigneeId: id }))).toEqual(["/newAssigneeId"]);
    expect(build("i", "REASSIGN", { note: "x", newAssigneeId: id2 }, { currentAssigneeId: id }).ok).toBe(true);
  });
  it("limits note, evidence count and duplicates", () => {
    expect(paths(build("i", "REOPEN", { note: "x".repeat(10001) }))).toEqual(["/note"]);
    const many = Array.from({ length: 11 }, (_, n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`);
    expect(paths(build("i", "SUBMIT", { note: "x", evidenceRevisionIds: many }))).toEqual(["/evidenceRevisionIds"]);
    expect(paths(build("i", "SUBMIT", { note: "x", evidenceRevisionIds: [id, id] }))).toEqual(["/evidenceRevisionIds"]);
  });
  it("form spec", () => {
    expect(transitionFormSpec("SUBMIT")).toMatchObject({ note: "required", evidenceMin: 1 });
    expect(transitionFormSpec("REASSIGN").assigneePicker).toBe("required");
    expect(transitionFormSpec("START").note).toBe("optional");
  });
  it("maps server pointers", () => {
    expect(mapServerPointer("/evidenceRevisionIds/3")).toBe("evidence");
    expect(mapServerPointer("/body/note")).toBe("note");
    expect(mapServerPointer("/body/newAssigneeId")).toBe("assignee");
    expect(mapServerPointer("/repairRevisionId")).toBe("repair");
    expect(mapServerPointer("/whatever")).toBe("form");
    expect(mapServerPointer("")).toBe("form");
  });
});
