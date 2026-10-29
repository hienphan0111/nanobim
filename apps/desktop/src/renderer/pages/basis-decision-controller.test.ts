import { describe, expect, it, vi } from "vitest";
import { BasisDecisionController, type BasisDecision } from "./basis-decision-controller.js";
import type { BasisVersionItem } from "./basis-versions-controller.js";

const P = "11111111-1111-4111-8111-111111111111";
const row: BasisVersionItem = {
  id: "b1", projectId: P, sequence: 2, state: "IN_REVIEW", sourceRevisionIds: ["s1"], assumptions: null,
  effectiveDate: "2026-03-01", createdBy: P, createdAt: "2026-03-01T00:00:00Z", revision: 1, etag: "row-etag",
};
const fail = (statusCode: number, code: string, extra: Record<string, unknown> = {}) => ({ statusCode, error: { code, message: code, retryable: false, ...extra } });

function setup(decision: BasisDecision = "APPROVE", options: { canSubmit?: () => boolean } = {}) {
  const approveBasis = vi.fn().mockResolvedValue({ result: { id: "a1" } });
  const basis = { reload: vi.fn().mockResolvedValue(undefined) };
  let n = 0;
  const c = new BasisDecisionController({ shared: { approveBasis } } as never, P, row, decision, basis, { newIntentId: () => `intent-${++n}`, ...options });
  return { c, approveBasis, basis };
}

describe("BasisDecisionController", () => {
  it("sends the row etag, revisionId === versionId, the trimmed note and an intentId only", async () => {
    const { c, approveBasis, basis } = setup("REJECT");
    c.setNote("  không đạt  ");
    await c.submit();
    expect(approveBasis).toHaveBeenCalledTimes(1);
    expect(approveBasis.mock.calls[0]![0]).toEqual({
      path: { projectId: P, versionId: "b1" },
      header: { "If-Match": "row-etag" },
      body: { decision: "REJECT", revisionId: "b1", note: "không đạt" },
    });
    expect(approveBasis.mock.calls[0]![1]).toEqual({ intentId: "intent-1" });
    expect(basis.reload).toHaveBeenCalledTimes(1);
    expect(basis.reload).toHaveBeenCalledWith("Đã từ chối căn cứ.");
    expect(c.getState().done).toBe(true);
  });

  it("disables confirm for an empty, 2001-character, offline or saving note", async () => {
    let online = true;
    const { c, approveBasis } = setup("APPROVE", { canSubmit: () => online });
    expect(c.getState().canSubmit).toBe(false);
    c.setNote("   ");
    expect(c.getState().canSubmit).toBe(false);
    c.setNote("x".repeat(2001));
    expect(c.getState().canSubmit).toBe(false);
    expect(c.getState().noteError).not.toBeNull();
    c.setNote("x".repeat(2000));
    expect(c.getState().canSubmit).toBe(true);
    online = false;
    expect(c.getState().canSubmit).toBe(false);
    online = true;
    const first = c.submit();
    expect(c.getState().canSubmit).toBe(false);
    void c.submit();
    await first;
    expect(approveBasis).toHaveBeenCalledTimes(1);
  });

  it("reuses the intent after a 5xx and renews it when the note changes", async () => {
    const { c, approveBasis } = setup();
    approveBasis.mockResolvedValueOnce(fail(503, "INTERNAL", { retryable: true }));
    approveBasis.mockResolvedValueOnce(fail(503, "INTERNAL", { retryable: true }));
    c.setNote("ok");
    await c.submit();
    expect(c.getState().retryable).toBe(true);
    await c.submit();
    c.setNote("ok 2");
    await c.submit();
    expect(approveBasis.mock.calls.map((x) => x[1].intentId)).toEqual(["intent-1", "intent-1", "intent-2"]);
  });

  it("tells dual control apart from a missing permission", async () => {
    const { c, approveBasis } = setup();
    c.setNote("ok");
    approveBasis.mockResolvedValueOnce(fail(403, "FORBIDDEN", { details: { reason: "DUAL_CONTROL" } }));
    await c.submit();
    expect(c.getState().message).toBe("người đề xuất không được tự duyệt");
    approveBasis.mockResolvedValueOnce(fail(403, "FORBIDDEN"));
    await c.submit();
    expect(c.getState().message).toBe("cần quyền duyệt kỹ thuật");
  });

  it.each([
    [409, "PRECONDITION_FAILED_STALE"], [428, "PRECONDITION_REQUIRED"], [409, "BASIS_STATE_INVALID"], [409, "BASIS_REVISION_MISMATCH"],
  ])("reloads the list once on %i %s", async (status, code) => {
    const { c, approveBasis, basis } = setup();
    approveBasis.mockResolvedValueOnce(fail(status, code));
    c.setNote("ok");
    await c.submit();
    expect(c.getState().message).toBe("căn cứ đã thay đổi");
    expect(basis.reload).toHaveBeenCalledTimes(1);
    expect(basis.reload).toHaveBeenCalledWith("căn cứ đã thay đổi");
    expect(c.getState().done).toBe(false);
  });

  it("maps source, archived and validation errors without reloading", async () => {
    const { c, approveBasis, basis } = setup();
    c.setNote("ok");
    approveBasis.mockResolvedValueOnce(fail(409, "BASIS_SOURCE_NOT_ACTIVE"));
    await c.submit();
    expect(c.getState().message).toBe("có tài liệu căn cứ không còn hiệu lực");
    approveBasis.mockResolvedValueOnce(fail(409, "PROJECT_ARCHIVED"));
    await c.submit();
    expect(c.getState().message).toBe("dự án đã lưu trữ");
    approveBasis.mockResolvedValueOnce(fail(422, "VALIDATION_FAILED"));
    await c.submit();
    expect(c.getState().noteError).not.toBeNull();
    expect(basis.reload).not.toHaveBeenCalled();
  });

  it("treats offline and a thrown call as retryable", async () => {
    const { c, approveBasis } = setup();
    c.setNote("ok");
    approveBasis.mockResolvedValueOnce(fail(0, "OFFLINE"));
    await c.submit();
    expect(c.getState().retryable).toBe(true);
    approveBasis.mockRejectedValueOnce(new Error("boom"));
    await c.submit();
    expect(c.getState().retryable).toBe(true);
    expect(approveBasis.mock.calls.map((x) => x[1].intentId)).toEqual(["intent-1", "intent-1"]);
  });

  it("ignores a late response after dispose", async () => {
    const { c, approveBasis, basis } = setup();
    let resolve!: (v: unknown) => void;
    approveBasis.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    c.setNote("ok");
    const pending = c.submit();
    c.dispose();
    resolve({ result: { id: "a1" } });
    await pending;
    expect(basis.reload).not.toHaveBeenCalled();
  });
});
