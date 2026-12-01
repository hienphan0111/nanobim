import { describe, expect, it, vi } from "vitest";
import { validateIssueCreate } from "@mach-bim/issue-core";
import type { CheckFinding, CheckRun } from "./check-run-controller";
import { findingIssuePrefill, IssueFromFindingController, type IssueFromFindingApi } from "./issue-from-finding-controller";
import { issueFromFindingErrorMessage } from "./issue-from-finding-messages";

const P = "11111111-1111-4111-8111-111111111111";
const BIND = "66666666-6666-4666-8666-666666666666";
const EXISTING = "33333333-3333-4333-8333-333333333333";
const finding = { id: "44444444-4444-4444-8444-444444444444", ruleVersionId: "rv1", ruleId: "R1", severity: "HIGH", elementUniqueId: "E-1", actual: null, expected: "REQUIRED" } as unknown as CheckFinding;
const run = {
  id: "run1",
  snapshotId: "55555555-5555-4555-8555-555555555555",
  ruleSummaries: [{ ruleVersionId: "rv1", ruleId: "R1", title: "Có tên" }],
} as unknown as CheckRun;
const ok = (result: unknown) => ({ ok: true, statusCode: 201, result }) as never;
const fail = (statusCode: number, error: object) => ({ ok: false, statusCode, error }) as never;

function setup() {
  const createIssue = vi.fn<IssueFromFindingApi["shared"]["createIssue"]>(async () => ok({ id: "i1", title: "T" }));
  let n = 0;
  const c = new IssueFromFindingController({ shared: { createIssue } }, P, finding, run, BIND, () => `n${++n}`);
  const values = { ...findingIssuePrefill(finding, run), assigneeId: "22222222-2222-4222-8222-222222222222" };
  return { c, createIssue, values };
}

describe("findingIssuePrefill", () => {
  it("uses the rule title and handles null actual", () => {
    const v = findingIssuePrefill(finding, run);
    expect(v.title).toBe("Có tên – E-1");
    expect(v.severity).toBe("HIGH");
    expect(v.description).toContain("không có giá trị");
    expect(v.description).toContain("REQUIRED");
    expect(v.description).toContain("run1");
    expect(v.assigneeId).toBe("");
    expect(v.dueDate).toBe("");
  });
  it("falls back to ruleId", () => {
    expect(findingIssuePrefill(finding, { ...run, ruleSummaries: null }).title).toBe("R1 – E-1");
  });
  it("cuts long titles without splitting a surrogate pair", () => {
    const long = findingIssuePrefill({ ...finding, elementUniqueId: "x".repeat(250) }, run);
    expect(long.title).toHaveLength(200);
    const pair = findingIssuePrefill({ ...finding, elementUniqueId: "x".repeat(190) + "😀😀" }, run);
    expect(pair.title.length).toBeLessThanOrEqual(200);
    expect(pair.title).toHaveLength(199);
    expect(pair.title.charCodeAt(pair.title.length - 1) & 0xfc00).not.toBe(0xd800);
  });
});

describe("IssueFromFindingController", () => {
  it("sends findingId with MODEL source and no viewpointId", async () => {
    const s = setup();
    await s.c.submit(s.values);
    const [payload] = s.createIssue.mock.calls[0]!;
    expect(payload.body).toMatchObject({ findingId: finding.id, source: { kind: "MODEL", bindingId: BIND, snapshotId: run.snapshotId } });
    expect(payload.body).not.toHaveProperty("viewpointId");
    expect(validateIssueCreate(payload.body).ok).toBe(true);
    expect(s.c.getState().kind).toBe("done");
  });

  it("409 gives duplicate; resend needs a reason and uses a new intent", async () => {
    const s = setup();
    s.createIssue.mockResolvedValueOnce(fail(409, { code: "FINDING_ALREADY_LINKED", details: { issueId: EXISTING } }));
    await s.c.submit(s.values);
    expect(s.c.getState()).toEqual({ kind: "duplicate", existingIssueId: EXISTING });
    await s.c.resendWithReason("  ");
    await s.c.resendWithReason("x".repeat(501));
    expect(s.createIssue).toHaveBeenCalledTimes(1);
    expect(s.c.getFieldErrors()["/duplicateReason"]).toBeDefined();
    await s.c.resendWithReason(" lý do ");
    expect(s.createIssue).toHaveBeenCalledTimes(2);
    expect(s.createIssue.mock.calls[1]![0].body).toMatchObject({ duplicateReason: "lý do", findingId: finding.id });
    expect(s.createIssue.mock.calls[1]![1]).not.toEqual(s.createIssue.mock.calls[0]![1]);
    expect(s.c.getState().kind).toBe("done");
  });

  it("409 without a valid issue id fails", async () => {
    const s = setup();
    s.createIssue.mockResolvedValueOnce(fail(409, { code: "FINDING_ALREADY_LINKED", details: { issueId: "nope" } }));
    await s.c.submit(s.values);
    expect(s.c.getState()).toEqual({ kind: "failed", errorKind: "REQUEST_FAILED" });
  });

  it("maps 403 and 422 findingId", async () => {
    const s = setup();
    s.createIssue.mockResolvedValueOnce(fail(403, { code: "FORBIDDEN" }));
    await s.c.submit(s.values);
    expect(issueFromFindingErrorMessage((s.c.getState() as { errorKind: string }).errorKind)).toBe("Bạn không có quyền tạo issue");
    s.createIssue.mockResolvedValueOnce(fail(422, { code: "X", fieldErrors: [{ path: "/body/findingId" }] }));
    await s.c.submit(s.values);
    expect(issueFromFindingErrorMessage((s.c.getState() as { errorKind: string }).errorKind)).toBe("Phát hiện này không còn tạo được issue");
  });

  it("drops a reply after dispose", async () => {
    const s = setup();
    let release!: (v: never) => void;
    s.createIssue.mockReturnValueOnce(new Promise((r) => (release = r)));
    const listener = vi.fn();
    s.c.subscribe(listener);
    const p = s.c.submit(s.values);
    expect(s.c.getState().kind).toBe("submitting");
    s.c.dispose();
    release(ok({ id: "i1" }));
    await p;
    expect(s.c.getState().kind).toBe("submitting");
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("retries a lost reply under the same intent, but a 4xx verdict ends it", async () => {
    const s = setup();
    s.createIssue.mockRejectedValueOnce(new Error("timeout"));
    await s.c.submit(s.values);
    expect(s.c.getState()).toEqual({ kind: "failed", errorKind: "REQUEST_FAILED" });
    s.createIssue.mockResolvedValueOnce(fail(403, { code: "FORBIDDEN" }));
    await s.c.submit(s.values);
    await s.c.submit(s.values);
    const intents = s.createIssue.mock.calls.map((c) => c[1]?.intentId);
    expect(intents[1]).toBe(intents[0]);
    expect(intents[2]).not.toBe(intents[1]);
    expect(s.c.getState().kind).toBe("done");
  });
});
