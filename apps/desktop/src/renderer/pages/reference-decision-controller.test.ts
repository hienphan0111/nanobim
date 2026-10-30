import { describe, expect, it, vi } from "vitest";
import { ReferenceDecisionController, type ReferenceDecision, type ReferenceDecisionRow } from "./reference-decision-controller.js";

const P = "11111111-1111-4111-8111-111111111111";
const row: ReferenceDecisionRow = { id: "r1", code: "TCVN-1", etag: "e1", sourceRevisionId: "s1", ownerId: "owner" };
const fail = (statusCode: number, code: string, extra: Record<string, unknown> = {}) => ({ statusCode, error: { code, message: "SERVER TEXT", retryable: false, ...extra } });

function setup(decision: ReferenceDecision = "APPROVE", r: ReferenceDecisionRow = row) {
  const approveReference = vi.fn().mockResolvedValue({ result: { id: "a1" } });
  const references = { reload: vi.fn().mockResolvedValue(undefined) };
  let n = 0;
  const c = new ReferenceDecisionController({ shared: { approveReference } } as never, P, r, decision, references, { newIntentId: () => `intent-${++n}` });
  return { c, approveReference, references };
}

describe("ReferenceDecisionController", () => {
  it("sends If-Match, revisionId, trimmed note and intentId, then reloads with a notice", async () => {
    const { c, approveReference, references } = setup("REJECT");
    c.setNote("  không đạt  ");
    await c.submit();
    expect(approveReference.mock.calls[0]![0]).toEqual({
      path: { projectId: P, referenceId: "r1" },
      header: { "If-Match": "e1" },
      body: { decision: "REJECT", revisionId: "s1", note: "không đạt" },
    });
    expect(approveReference.mock.calls[0]![1]).toEqual({ intentId: "intent-1" });
    expect(references.reload).toHaveBeenCalledWith("đã từ chối TCVN-1");
    expect(c.getState().done).toBe(true);
  });

  it("announces approval", async () => {
    const { c, references } = setup("APPROVE");
    c.setNote("ok");
    await c.submit();
    expect(references.reload).toHaveBeenCalledWith("đã duyệt TCVN-1");
  });

  it("cannot submit empty or >2000 notes", async () => {
    const { c, approveReference } = setup();
    expect(c.getState().canSubmit).toBe(false);
    c.setNote("   ");
    expect(c.getState().canSubmit).toBe(false);
    c.setNote("x".repeat(2001));
    expect(c.getState().canSubmit).toBe(false);
    expect(c.getState().noteError).not.toBeNull();
    await c.submit();
    expect(approveReference).not.toHaveBeenCalled();
    c.setNote(" " + "x".repeat(2000) + " ");
    expect(c.getState().canSubmit).toBe(true);
  });

  it("reuses the intent after a 5xx retry and keeps the note", async () => {
    const { c, approveReference } = setup();
    approveReference.mockResolvedValueOnce(fail(503, "UNAVAILABLE"));
    c.setNote("ok");
    await c.submit();
    expect(c.getState().retryable).toBe(true);
    expect(c.getState().note).toBe("ok");
    await c.submit();
    expect(approveReference.mock.calls.map((x) => x[1].intentId)).toEqual(["intent-1", "intent-1"]);
  });

  it("renews the intent when the note changes", async () => {
    const { c, approveReference } = setup();
    approveReference.mockResolvedValueOnce(fail(503, "UNAVAILABLE"));
    c.setNote("ok");
    await c.submit();
    c.setNote("ok2");
    await c.submit();
    expect(approveReference.mock.calls.map((x) => x[1].intentId)).toEqual(["intent-1", "intent-2"]);
  });

  it("uses a new intent for a different etag", async () => {
    const a = setup();
    a.approveReference.mockResolvedValueOnce(fail(409, "PRECONDITION_FAILED_STALE"));
    a.c.setNote("ok");
    await a.c.submit();
    const next = new ReferenceDecisionController({ shared: { approveReference: a.approveReference } } as never, P, { ...row, etag: "e2" }, "APPROVE", a.references, { newIntentId: () => "intent-9" });
    next.setNote("ok");
    await next.submit();
    expect(a.approveReference.mock.calls[1]![1]).toEqual({ intentId: "intent-9" });
  });

  it.each([
    [fail(403, "FORBIDDEN", { details: { reason: "DUAL_CONTROL" } }), "người phụ trách hoặc người tạo không được tự duyệt", false],
    [fail(403, "FORBIDDEN"), "cần quyền duyệt kỹ thuật", false],
    [fail(409, "PRECONDITION_FAILED_STALE"), "tài liệu căn cứ đã thay đổi", true],
    [fail(409, "REFERENCE_STATE_INVALID"), "tài liệu căn cứ đã thay đổi", true],
    [fail(409, "REFERENCE_REVISION_MISMATCH"), "tài liệu căn cứ đã thay đổi", true],
    [fail(428, "PRECONDITION_REQUIRED"), "tài liệu căn cứ đã thay đổi", true],
    [fail(409, "SOURCE_NOT_READY"), "tài liệu nguồn chưa sẵn sàng", false],
    [fail(409, "PROJECT_ARCHIVED"), "dự án đã lưu trữ", false],
  ])("maps %j", async (frame, text, reloads) => {
    const { c, approveReference, references } = setup();
    approveReference.mockResolvedValueOnce(frame);
    c.setNote("ok");
    await c.submit();
    expect(c.getState().message).toBe(text);
    expect(c.getState().message).not.toContain("SERVER TEXT");
    expect(references.reload).toHaveBeenCalledTimes(reloads ? 1 : 0);
    if (reloads) expect(references.reload).toHaveBeenCalledWith(text);
  });

  it("treats offline and thrown errors as retryable", async () => {
    const { c, approveReference } = setup();
    approveReference.mockResolvedValueOnce(fail(0, "OFFLINE")).mockRejectedValueOnce(new Error("x"));
    c.setNote("ok");
    await c.submit();
    expect(c.getState().retryable).toBe(true);
    await c.submit();
    expect(c.getState().retryable).toBe(true);
    expect(c.getState().note).toBe("ok");
  });

  it("ignores late replies after dispose", async () => {
    const { c, approveReference, references } = setup();
    let resolve!: (v: unknown) => void;
    approveReference.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    c.setNote("ok");
    const p = c.submit();
    c.dispose();
    resolve({ result: {} });
    await p;
    expect(references.reload).not.toHaveBeenCalled();
    expect(c.getState().done).toBe(false);
  });
});
