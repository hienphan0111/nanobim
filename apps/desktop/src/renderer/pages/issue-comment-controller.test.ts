import { describe, expect, it, vi } from "vitest";
import { IssueCommentController, type CommentDetail } from "./issue-comment-controller.js";

const P = "p1";
const I = "i1";
const comment = (n: number, text = "hi") => ({
  id: `c${n}`, issueId: I, authorId: "u", text, attachmentRevisionIds: [], createdAt: "2026-10-18T23:30:00Z",
});
const errFrame = (statusCode: number, code: string) => ({ ok: false, statusCode, error: { code, message: "m" } });

function make(etag: string | null = 'W/"e1"', canSubmit?: () => boolean, onPosted?: (c: unknown) => void) {
  const addIssueComment = vi.fn();
  const detail = {
    ifMatch: vi.fn(() => (etag === null ? undefined : { "If-Match": etag })),
    reload: vi.fn(async () => {}),
  } satisfies CommentDetail;
  let n = 0;
  const c = new IssueCommentController({ shared: { addIssueComment } }, detail, P, I, () => `intent-${++n}`, canSubmit, onPosted);
  return { c, addIssueComment, detail };
}

describe("IssueCommentController", () => {
  it("blocks direct submits without consuming an intent or changing the draft", async () => {
    let allowed = false;
    const { c, addIssueComment } = make(undefined, () => allowed);
    addIssueComment.mockResolvedValue({ result: comment(1) });
    c.edit("keep me");
    const before = c.getState();
    await c.submit();
    expect(addIssueComment).not.toHaveBeenCalled();
    expect(c.getState()).toBe(before);
    allowed = true;
    expect(addIssueComment).not.toHaveBeenCalled();
    await c.submit();
    expect(addIssueComment).toHaveBeenCalledTimes(1);
    expect(addIssueComment).toHaveBeenCalledWith(expect.objectContaining({ body: { text: "keep me", attachmentRevisionIds: [] } }), { intentId: "intent-1" });
  });

  it("rejects empty, whitespace-only and over-long text without sending", async () => {
    const { c, addIssueComment } = make();
    for (const t of ["", "  \n ", "x".repeat(10001)]) {
      c.edit(t);
      await c.submit();
      expect(c.getState().textInvalid).toBe(true);
    }
    expect(addIssueComment).not.toHaveBeenCalled();
  });

  it("sends trimmed text, If-Match byte-equal and the intentId", async () => {
    const { c, addIssueComment } = make();
    addIssueComment.mockResolvedValue({ ok: true, result: comment(1), etag: "x" });
    c.edit("  hi ");
    await c.submit();
    expect(addIssueComment).toHaveBeenCalledWith(
      {
        path: { projectId: P, issueId: I },
        header: { "If-Match": 'W/"e1"' },
        body: { text: "hi", attachmentRevisionIds: [] },
      },
      { intentId: "intent-1" },
    );
  });

  it("sends nothing without an ETag", async () => {
    const { c, addIssueComment } = make(null);
    c.edit("hi");
    await c.submit();
    expect(addIssueComment).not.toHaveBeenCalled();
  });

  it("sends one call for a double submit", async () => {
    const { c, addIssueComment } = make();
    addIssueComment.mockResolvedValue({ ok: true, result: comment(1), etag: "x" });
    c.edit("hi");
    await Promise.all([c.submit(), c.submit()]);
    expect(addIssueComment).toHaveBeenCalledTimes(1);
  });

  it("reuses the intent on retry after a failure, new one after edit or success", async () => {
    const { c, addIssueComment } = make();
    addIssueComment.mockRejectedValueOnce(new Error("net")).mockResolvedValueOnce(errFrame(503, "X"));
    addIssueComment.mockResolvedValue({ ok: true, result: comment(1), etag: "x" });
    c.edit("hi");
    await c.submit();
    expect(c.getState().failure?.kind).toBe("requestFailed");
    await c.submit();
    c.edit("hi!");
    await c.submit();
    c.edit("again");
    await c.submit();
    const ids = addIssueComment.mock.calls.map((call) => call[1].intentId);
    expect(ids).toEqual(["intent-1", "intent-1", "intent-2", "intent-3"]);
  });

  it("keeps the text on 409/428, offers reload and does not resend", async () => {
    for (const status of [409, 428]) {
      const { c, addIssueComment, detail } = make();
      addIssueComment.mockResolvedValue(errFrame(status, "CONFLICT"));
      c.edit("keep me");
      await c.submit();
      expect(c.getState().text).toBe("keep me");
      expect(c.getState().failure?.kind).toBe("conflict");
      expect(addIssueComment).toHaveBeenCalledTimes(1);
      expect(detail.reload).not.toHaveBeenCalled();
      await c.reload();
      expect(detail.reload).toHaveBeenCalledTimes(1);
      expect(c.getState().text).toBe("keep me");
    }
  });

  it("on success hands the comment to onPosted, clears the text and reloads once", async () => {
    const onPosted = vi.fn();
    const { c, addIssueComment, detail } = make(undefined, undefined, onPosted);
    addIssueComment.mockResolvedValue({ ok: true, result: comment(1, "<img src=x onerror=alert(1)>"), etag: "x" });
    c.edit("<img src=x onerror=alert(1)>");
    await c.submit();
    expect(c.getState().text).toBe("");
    expect(onPosted).toHaveBeenCalledWith(comment(1, "<img src=x onerror=alert(1)>"));
    expect(detail.reload).toHaveBeenCalledTimes(1);
  });
});
