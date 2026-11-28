import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { IssueCommentController } from "./issue-comment-controller.js";
import { IssueCommentForm } from "./issue-comment.js";
import { issueCommentMessages as m } from "./issue-comment-messages.js";

const XSS = "<img src=x onerror=alert(1)>";

async function posted() {
  const addIssueComment = vi.fn().mockResolvedValue({
    ok: true,
    result: { id: "c1", issueId: "i", authorId: "u", text: XSS, attachmentRevisionIds: [], createdAt: "2026-10-18T00:00:00Z" },
    etag: "x",
  });
  const detail = { ifMatch: () => ({ "If-Match": "e" }), reload: vi.fn(async () => {}) };
  const c = new IssueCommentController({ shared: { addIssueComment } }, detail, "p", "i");
  c.edit(XSS);
  await c.submit();
  return c;
}

describe("IssueCommentForm markup", () => {
  it("renders a posted comment as literal text", async () => {
    const html = renderToStaticMarkup(<IssueCommentForm controller={await posted()} canSubmit />);
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });

  it("disables submit when canSubmit is false", async () => {
    const html = renderToStaticMarkup(<IssueCommentForm controller={await posted()} canSubmit={false} />);
    expect(html).toMatch(/<button type="submit" class="button primary" disabled/);
  });

  it("shows the conflict message and a Reload button on 409", async () => {
    const addIssueComment = vi.fn().mockResolvedValue({ ok: false, statusCode: 409, error: { code: "CONFLICT", message: "m" } });
    const detail = { ifMatch: () => ({ "If-Match": "e" }), reload: vi.fn(async () => {}) };
    const c = new IssueCommentController({ shared: { addIssueComment } }, detail, "p", "i");
    c.edit("keep me");
    await c.submit();
    const html = renderToStaticMarkup(<IssueCommentForm controller={c} canSubmit />);
    expect(html).toContain(m.conflict);
    expect(html).toContain(`<button type="button" class="button small">${m.reload}</button>`);
    expect(html).toContain("keep me</textarea>");
  });
});
