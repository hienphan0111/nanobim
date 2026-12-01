import { describe, expect, it, vi } from "vitest";
import type { IssueDto } from "./issue-detail-controller.js";
import { IssueTransitionController, type TransitionDetail } from "./issue-transition-controller.js";

const P = "p1";
const I = "i1";
const UUID = "123e4567-e89b-42d3-a456-426614174000";
const dto = (status = "TRIAGED"): IssueDto => ({
  id: I, projectId: P, revision: 4, code: "ISS-1", allowedActions: [], attachmentRevisionIds: [], status: status as IssueDto["status"], title: "t", assigneeId: "u",
  source: { kind: "MODEL" }, createdAt: "2026-10-18T23:30:00Z",
});
const errFrame = (statusCode: number, code: string) => ({ ok: false, statusCode, error: { code, message: "m" } });

function make(etag: string | null = 'W/"e1"', canSubmit?: () => boolean) {
  const transitionIssue = vi.fn();
  const detail = {
    ifMatch: vi.fn(() => (etag === null ? undefined : { "If-Match": etag })),
    applyIssue: vi.fn(),
    reload: vi.fn(async () => {}),
  } satisfies TransitionDetail;
  let n = 0;
  const c = new IssueTransitionController({ shared: { transitionIssue } }, detail, P, I, () => `intent-${++n}`, canSubmit);
  return { c, transitionIssue, detail };
}

describe("IssueTransitionController", () => {
  it("blocks direct submits without consuming an intent or changing the draft", async () => {
    let allowed = false;
    const { c, transitionIssue } = make(undefined, () => allowed);
    transitionIssue.mockResolvedValue({ result: dto() });
    c.edit({ action: "REASSIGN", note: "keep me", newAssigneeId: UUID });
    const before = c.getState();
    await c.submit();
    expect(transitionIssue).not.toHaveBeenCalled();
    expect(c.getState()).toBe(before);
    allowed = true;
    expect(transitionIssue).not.toHaveBeenCalled();
    await c.submit();
    expect(transitionIssue).toHaveBeenCalledTimes(1);
    expect(transitionIssue).toHaveBeenCalledWith(expect.objectContaining({ body: { action: "REASSIGN", note: "keep me", newAssigneeId: UUID, evidenceRevisionIds: [] } }), { intentId: "intent-1" });
  });

  it("shows field errors and sends nothing for an invalid body", async () => {
    const { c, transitionIssue } = make();
    c.edit({ note: "x".repeat(10001) });
    await c.submit();
    expect(Object.keys(c.getState().fieldErrors).join()).toContain("note");
    c.edit({ note: "", action: "REASSIGN", newAssigneeId: "nope" });
    await c.submit();
    expect(Object.keys(c.getState().fieldErrors).join()).toContain("newAssigneeId");
    expect(transitionIssue).not.toHaveBeenCalled();
  });

  it("sends If-Match as returned, empty evidence and the intentId", async () => {
    const { c, transitionIssue } = make();
    transitionIssue.mockResolvedValue({ ok: true, result: dto(), etag: "x" });
    c.edit({ note: "hi" });
    await c.submit();
    expect(transitionIssue).toHaveBeenCalledWith(
      {
        path: { projectId: P, issueId: I },
        header: { "If-Match": 'W/"e1"' },
        body: { action: "TRIAGE", note: "hi", evidenceRevisionIds: [] },
      },
      { intentId: "intent-1" },
    );
  });

  it("sends nothing without an ETag", async () => {
    const { c, transitionIssue } = make(null);
    await c.submit();
    expect(transitionIssue).not.toHaveBeenCalled();
  });

  it("sends one call for a double submit", async () => {
    const { c, transitionIssue } = make();
    transitionIssue.mockReturnValue(new Promise(() => {}));
    void c.submit();
    void c.submit();
    expect(transitionIssue).toHaveBeenCalledTimes(1);
  });

  it("reuses the intent on retry, renews it after an edit and after success", async () => {
    const { c, transitionIssue } = make();
    transitionIssue.mockRejectedValueOnce(new Error("net")).mockResolvedValueOnce(errFrame(503, "UNAVAILABLE"));
    await c.submit();
    await c.submit();
    c.edit({ note: "changed" });
    transitionIssue.mockResolvedValueOnce({ ok: true, result: dto() }).mockResolvedValueOnce({ ok: true, result: dto() });
    await c.submit();
    await c.submit();
    const ids = transitionIssue.mock.calls.map((call) => call[1].intentId);
    expect(ids).toEqual(["intent-1", "intent-1", "intent-2", "intent-3"]);
  });

  it("starts a new intent after a 4xx verdict so a resubmit after reload is not an idempotency conflict", async () => {
    const { c, transitionIssue } = make();
    transitionIssue.mockResolvedValueOnce(errFrame(409, "STALE")).mockResolvedValueOnce(errFrame(403, "FORBIDDEN_ROLE"));
    await c.submit();
    await c.reload();
    await c.submit();
    const ids = transitionIssue.mock.calls.map((call) => call[1].intentId);
    expect(ids).toEqual(["intent-1", "intent-2"]);
  });

  it("keeps the note and makes no second call on 409 and 428", async () => {
    for (const status of [409, 428]) {
      const { c, transitionIssue, detail } = make();
      transitionIssue.mockResolvedValue(errFrame(status, "STALE"));
      c.edit({ note: "keep me" });
      await c.submit();
      expect(transitionIssue).toHaveBeenCalledTimes(1);
      expect(c.getState()).toMatchObject({ note: "keep me", failure: { conflict: true, code: "STALE" } });
      expect(detail.reload).not.toHaveBeenCalled();
      await c.reload();
      expect(detail.reload).toHaveBeenCalledTimes(1);
      expect(c.getState().note).toBe("keep me");
    }
  });

  it("surfaces 403 with the server code and no conflict", async () => {
    const { c, transitionIssue } = make();
    transitionIssue.mockResolvedValue(errFrame(403, "FORBIDDEN_ROLE"));
    await c.submit();
    expect(c.getState().failure).toEqual({ messageKey: "issue.transition.forbidden", code: "FORBIDDEN_ROLE", conflict: false });
  });

  it("applies the returned issue and reloads once on success", async () => {
    const { c, transitionIssue, detail } = make();
    const next = dto("IN_PROGRESS");
    transitionIssue.mockResolvedValue({ ok: true, result: next });
    await c.submit();
    expect(detail.applyIssue).toHaveBeenCalledWith(next);
    expect(detail.reload).toHaveBeenCalledTimes(1);
  });

  it("ignores a reply that arrives after dispose", async () => {
    const { c, transitionIssue, detail } = make();
    let resolve!: (v: unknown) => void;
    transitionIssue.mockReturnValue(new Promise((r) => { resolve = r; }));
    const p = c.submit();
    c.dispose();
    resolve({ ok: true, result: dto() });
    await p;
    expect(detail.applyIssue).not.toHaveBeenCalled();
    expect(detail.reload).not.toHaveBeenCalled();
  });
});

describe("IssueTransitionController per-action forms", () => {
  const REV = "123e4567-e89b-42d3-a456-426614174111";
  const OTHER = "123e4567-e89b-42d3-a456-426614174222";
  function withEvidence(currentAssigneeId: string | null = null) {
    const transitionIssue = vi.fn();
    const detail = { ifMatch: () => ({ "If-Match": 'W/"e1"' }), applyIssue: vi.fn(), reload: vi.fn(async () => {}) } satisfies TransitionDetail;
    const api = {
      assets: {
        pick: vi.fn().mockResolvedValue({ result: { cancelled: false, file: { handleId: "h", name: "a.png", mimeType: "image/png", sizeBytes: 100 } } }),
        upload: vi.fn().mockResolvedValue({ result: { uploadId: "u", sha256: "a".repeat(64), sizeBytes: 100 } }),
      },
      shared: { finalizeUpload: vi.fn().mockResolvedValue({ result: { state: "READY", sourceRevisionId: REV } }) },
    };
    let n = 0;
    const c = new IssueTransitionController({ shared: { transitionIssue } }, detail, P, I, () => `intent-${++n}`, undefined, undefined,
      { evidenceApi: api as never, currentAssigneeId: () => currentAssigneeId });
    return { c, transitionIssue, detail };
  }

  it("refuses SUBMIT without an image, then sends the evidence id", async () => {
    const { c, transitionIssue } = withEvidence();
    c.choose("SUBMIT");
    c.edit({ note: "done" });
    await c.submit();
    expect(transitionIssue).not.toHaveBeenCalled();
    expect(c.getState().fieldErrors).toHaveProperty("/evidenceRevisionIds");
    await c.attach();
    expect(c.getState().attachments).toHaveLength(1);
    transitionIssue.mockResolvedValue({ result: dto() });
    await c.submit();
    expect(transitionIssue.mock.calls[0]![0].body).toMatchObject({ action: "SUBMIT", note: "done", evidenceRevisionIds: [REV] });
  });

  it("removes an image before submit", async () => {
    const { c } = withEvidence();
    c.choose("SUBMIT");
    await c.attach();
    c.removeAttachment(0);
    expect(c.getState().attachments).toHaveLength(0);
  });

  it("START sends on a single click with no note", async () => {
    const { c, transitionIssue } = withEvidence();
    transitionIssue.mockResolvedValue({ result: dto() });
    c.choose("START");
    await vi.waitFor(() => expect(transitionIssue).toHaveBeenCalledTimes(1));
    expect(transitionIssue.mock.calls[0]![0].body).toMatchObject({ action: "START", evidenceRevisionIds: [] });
  });

  it("rejects REASSIGN to the current assignee and sends newAssigneeId + note otherwise", async () => {
    const { c, transitionIssue } = withEvidence(OTHER);
    c.choose("REASSIGN");
    c.edit({ note: "why", newAssigneeId: OTHER });
    await c.submit();
    expect(transitionIssue).not.toHaveBeenCalled();
    expect(c.getState().fieldErrors).toHaveProperty("/newAssigneeId");
    transitionIssue.mockResolvedValue({ result: dto() });
    c.edit({ newAssigneeId: UUID });
    await c.submit();
    expect(transitionIssue.mock.calls[0]![0].body).toMatchObject({ action: "REASSIGN", note: "why", newAssigneeId: UUID });
  });

  it("keeps 422 pointers, including the image index", async () => {
    const { c, transitionIssue } = withEvidence();
    c.choose("SUBMIT");
    c.edit({ note: "x" });
    await c.attach();
    transitionIssue.mockResolvedValue({ statusCode: 422, error: { code: "VALIDATION", fieldErrors: [{ path: "/evidenceRevisionIds/0", code: "bad" }] } });
    await c.submit();
    expect(Object.keys(c.getState().fieldErrors)).toEqual(["/evidenceRevisionIds/0"]);
    expect(c.getState().note).toBe("x");
  });

  it("reloads the issue on a stale 409 and keeps the draft note", async () => {
    const { c, transitionIssue, detail } = withEvidence();
    c.choose("REOPEN");
    c.edit({ note: "draft" });
    transitionIssue.mockResolvedValue(errFrame(409, "PRECONDITION_FAILED_STALE"));
    await c.submit();
    expect(detail.reload).toHaveBeenCalledTimes(1);
    expect(c.getState().note).toBe("draft");
  });
});
