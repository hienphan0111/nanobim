import { describe, expect, it, vi } from "vitest";
import type { IssueDto } from "./issue-detail-controller.js";
import { IssueEditController, type EditDetail } from "./issue-edit-controller.js";
import { issueEditMessages as m } from "./issue-edit-messages.js";

const P = "p1";
const I = "i1";
const dto = (over: Partial<IssueDto> = {}): IssueDto => ({
  id: I, projectId: P, revision: 4, code: "ISS-1", allowedActions: [], attachmentRevisionIds: [], status: "OPEN", title: "Nứt dầm", assigneeId: "u",
  source: { kind: "GENERAL" }, createdAt: "2026-10-18T23:30:00Z", severity: "LOW", description: "mô tả", dueDate: "2026-12-01", ...over,
});
const err = (statusCode: number, code: string, fieldErrors?: { path: string; code: string; message: string }[]) => ({
  ok: false, statusCode, error: { code, message: "server says", ...(fieldErrors ? { fieldErrors } : {}) },
});

function make(issue: IssueDto = dto(), etag: string | null = 'W/"e1"', canSubmit?: () => boolean) {
  const updateIssue = vi.fn();
  const onUpdated = vi.fn();
  const detail = {
    ifMatch: vi.fn(() => (etag === null ? undefined : { "If-Match": etag })),
    applyIssue: vi.fn(),
    reload: vi.fn(async () => {}),
  } satisfies EditDetail;
  const newIntentId = vi.fn().mockReturnValueOnce("intent-1").mockReturnValue("intent-2");
  const c = new IssueEditController({ shared: { updateIssue } }, detail, () => issue, P, I, newIntentId, canSubmit, onUpdated);
  c.openForm();
  return { c, updateIssue, detail, onUpdated };
}

describe("IssueEditController", () => {
  it("prefills from the DTO", () => {
    const { c } = make();
    expect(c.getState().values).toEqual({ title: "Nứt dầm", description: "mô tả", severity: "LOW", dueDate: "2026-12-01" });
  });

  it("does not open on a CLOSED issue", () => {
    const { c } = make(dto({ status: "CLOSED" }));
    expect(c.getState().open).toBe(false);
  });

  it("closes without a call when nothing changed", async () => {
    const { c, updateIssue } = make();
    await c.submit();
    expect(updateIssue).not.toHaveBeenCalled();
    expect(c.getState().open).toBe(false);
  });

  it("sends only the changed field with the current If-Match, then adopts the result", async () => {
    const { c, updateIssue, detail, onUpdated } = make();
    const next = dto({ severity: "HIGH", revision: 5 });
    updateIssue.mockResolvedValue({ ok: true, result: next, etag: '"5"' });
    c.edit({ severity: "HIGH" });
    await c.submit();
    expect(updateIssue).toHaveBeenCalledWith(
      { path: { projectId: P, issueId: I }, header: { "If-Match": 'W/"e1"' }, body: { severity: "HIGH" } },
      { intentId: "intent-1" },
    );
    expect(detail.applyIssue).toHaveBeenCalledWith(next, '"5"');
    expect(onUpdated).toHaveBeenCalledTimes(1);
    expect(detail.reload).not.toHaveBeenCalled();
    expect(c.getState().open).toBe(false);
  });

  it("sends '' for a cleared description, null for a cleared due date and a trimmed title", async () => {
    const { c, updateIssue } = make();
    updateIssue.mockResolvedValue({ ok: true, result: dto() });
    c.edit({ title: "  Mới  ", description: "", dueDate: "" });
    await c.submit();
    expect(updateIssue.mock.calls[0]![0].body).toEqual({ title: "Mới", description: "", dueDate: null });
  });

  it("rejects invalid shapes without a call", async () => {
    const { c, updateIssue } = make();
    c.edit({ title: "   ", description: "x".repeat(10001), dueDate: "2026-02-30" });
    await c.submit();
    expect(Object.keys(c.getState().fieldErrors).sort()).toEqual(["/description", "/dueDate", "/title"]);
    expect(updateIssue).not.toHaveBeenCalled();
  });

  it("never fabricates an ETag", async () => {
    const { c, updateIssue } = make(dto(), null);
    c.edit({ severity: "HIGH" });
    await c.submit();
    expect(updateIssue).not.toHaveBeenCalled();
  });

  it("ignores a second submit while in flight", async () => {
    const { c, updateIssue } = make();
    let resolve!: (v: unknown) => void;
    updateIssue.mockReturnValue(new Promise((r) => { resolve = r; }));
    c.edit({ severity: "HIGH" });
    const first = c.submit();
    await c.submit();
    expect(updateIssue).toHaveBeenCalledTimes(1);
    resolve({ ok: true, result: dto() });
    await first;
  });

  it("stale 409: message, one reload, form closed, no resend", async () => {
    const { c, updateIssue, detail } = make();
    updateIssue.mockResolvedValue(err(409, "PRECONDITION_FAILED_STALE"));
    c.edit({ severity: "HIGH" });
    await c.submit();
    expect(c.getState()).toMatchObject({ open: false, message: m.stale });
    expect(detail.reload).toHaveBeenCalledTimes(1);
    expect(updateIssue).toHaveBeenCalledTimes(1);
  });

  it("ISSUE_CLOSED 409 shows the server message and reloads", async () => {
    const { c, updateIssue, detail } = make();
    updateIssue.mockResolvedValue(err(409, "ISSUE_CLOSED"));
    c.edit({ severity: "HIGH" });
    await c.submit();
    expect(c.getState().message).toBe("server says");
    expect(detail.reload).toHaveBeenCalledTimes(1);
  });

  it("403 shows the permission message and keeps the form", async () => {
    const { c, updateIssue, detail } = make();
    updateIssue.mockResolvedValue(err(403, "FORBIDDEN"));
    c.edit({ severity: "HIGH" });
    await c.submit();
    expect(c.getState()).toMatchObject({ open: true, message: "Bạn không có quyền sửa issue này." });
    expect(detail.reload).not.toHaveBeenCalled();
  });

  it("422 maps the JSON pointer to a field", async () => {
    const { c, updateIssue } = make();
    updateIssue.mockResolvedValue(err(422, "VALIDATION_FAILED", [{ path: "/body/title", code: "invalid", message: "x" }]));
    c.edit({ title: "Khác" });
    await c.submit();
    expect(c.getState().fieldErrors["/title"]).toBe(m.fieldErrors["/title"]);
    expect(c.getState().open).toBe(true);
  });

  it("offline gate sends nothing", async () => {
    const { c, updateIssue } = make(dto(), 'W/"e1"', () => false);
    c.edit({ severity: "HIGH" });
    await c.submit();
    expect(updateIssue).not.toHaveBeenCalled();
  });

  it("does not add a default severity to an unchanged legacy issue", async () => {
    const { c, updateIssue } = make(dto({ severity: undefined }));
    await c.submit();
    expect(updateIssue).not.toHaveBeenCalled();
    expect(c.getState().open).toBe(false);
  });

  it("discards a draft if another form has refreshed the detail's ETag", async () => {
    const issue = dto();
    const { c, updateIssue, detail } = make(issue);
    c.edit({ severity: "HIGH" });
    issue.title = "Changed by another user";
    detail.ifMatch.mockReturnValue({ "If-Match": '"new"' });
    await c.submit();
    expect(updateIssue).not.toHaveBeenCalled();
    expect(detail.reload).toHaveBeenCalledTimes(1);
    expect(c.getState()).toMatchObject({ open: false, message: m.stale });
  });

  it.each(["lost reply", "5xx"])("keeps the intent for an unchanged retry after %s", async (failure) => {
    const { c, updateIssue } = make();
    if (failure === "lost reply") updateIssue.mockRejectedValueOnce(new Error("timeout"));
    else updateIssue.mockResolvedValueOnce(err(503, "UNAVAILABLE"));
    updateIssue.mockResolvedValue({ ok: true, result: dto(), etag: '"5"' });
    c.edit({ severity: "HIGH" });
    await c.submit();
    await c.submit();
    expect(updateIssue.mock.calls[0]![1]).toEqual({ intentId: "intent-1" });
    expect(updateIssue.mock.calls[1]![1]).toEqual({ intentId: "intent-1" });
  });

  it("ends a failed intent when the payload changes", async () => {
    const { c, updateIssue } = make();
    updateIssue.mockRejectedValue(new Error("timeout"));
    c.edit({ severity: "HIGH" });
    await c.submit();
    c.edit({ severity: "CRITICAL" });
    await c.submit();
    expect(updateIssue.mock.calls[1]![1]).toEqual({ intentId: "intent-2" });
  });
});
