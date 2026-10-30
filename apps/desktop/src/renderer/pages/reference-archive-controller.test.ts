import { describe, expect, it, vi } from "vitest";
import { ReferenceArchiveController, type ReferenceArchiveRow } from "./reference-archive-controller.js";

const P = "11111111-1111-4111-8111-111111111111";
const row: ReferenceArchiveRow = { id: "r1", code: "TCVN-1", etag: "e1", state: "APPROVED_ACTIVE" };
const fail = (statusCode: number, code: string) => ({ statusCode, error: { code, message: "SERVER TEXT", retryable: false } });

function setup(r: ReferenceArchiveRow = row) {
  const archiveReference = vi.fn().mockResolvedValue({ result: { id: "r1" } });
  const references = { reload: vi.fn().mockResolvedValue(undefined) };
  let n = 0;
  const c = new ReferenceArchiveController({ shared: { archiveReference } } as never, P, r, references, { newIntentId: () => `intent-${++n}` });
  return { c, archiveReference, references };
}

describe("ReferenceArchiveController", () => {
  it("sends If-Match, trimmed reason and intentId, then reloads with a notice", async () => {
    const { c, archiveReference, references } = setup();
    c.setReason("  hết hiệu lực  ");
    await c.submit();
    expect(archiveReference.mock.calls[0]![0]).toEqual({
      path: { projectId: P, referenceId: "r1" },
      header: { "If-Match": "e1" },
      body: { reason: "hết hiệu lực" },
    });
    expect(archiveReference.mock.calls[0]![1]).toEqual({ intentId: "intent-1" });
    expect(references.reload).toHaveBeenCalledWith("đã lưu trữ TCVN-1");
    expect(c.getState().done).toBe(true);
  });

  it("cannot submit empty or >2000 reasons", async () => {
    const { c, archiveReference } = setup();
    expect(c.getState().canSubmit).toBe(false);
    c.setReason("   ");
    expect(c.getState().canSubmit).toBe(false);
    c.setReason("x".repeat(2001));
    expect(c.getState().canSubmit).toBe(false);
    expect(c.getState().reasonError).not.toBeNull();
    await c.submit();
    expect(archiveReference).not.toHaveBeenCalled();
    c.setReason("x".repeat(2000));
    expect(c.getState().canSubmit).toBe(true);
  });

  it("reuses the intent on a 5xx retry, renews it when the reason changes", async () => {
    const { c, archiveReference } = setup();
    archiveReference.mockResolvedValueOnce(fail(503, "UNAVAILABLE")).mockResolvedValueOnce(fail(503, "UNAVAILABLE"));
    c.setReason("a");
    await c.submit();
    expect(c.getState().retryable).toBe(true);
    expect(c.getState().reason).toBe("a");
    await c.submit();
    c.setReason("b");
    await c.submit();
    expect(archiveReference.mock.calls.map((x) => x[1].intentId)).toEqual(["intent-1", "intent-1", "intent-2"]);
  });

  it("uses a new intent for a different etag", async () => {
    const a = setup();
    a.archiveReference.mockResolvedValueOnce(fail(409, "PRECONDITION_FAILED_STALE"));
    a.c.setReason("a");
    await a.c.submit();
    const next = new ReferenceArchiveController({ shared: { archiveReference: a.archiveReference } } as never, P, { ...row, etag: "e2" }, a.references, { newIntentId: () => "intent-9" });
    next.setReason("a");
    await next.submit();
    expect(a.archiveReference.mock.calls[1]![1]).toEqual({ intentId: "intent-9" });
  });

  it.each([
    [fail(409, "PRECONDITION_FAILED_STALE"), "tài liệu căn cứ đã thay đổi", true],
    [fail(409, "REFERENCE_STATE_INVALID"), "tài liệu căn cứ đã thay đổi", true],
    [fail(428, "PRECONDITION_REQUIRED"), "tài liệu căn cứ đã thay đổi", true],
    [fail(403, "FORBIDDEN"), "cần quyền quản lý dự án", false],
    [fail(409, "PROJECT_ARCHIVED"), "dự án đã lưu trữ", false],
  ])("maps %j", async (frame, text, reloads) => {
    const { c, archiveReference, references } = setup();
    archiveReference.mockResolvedValueOnce(frame);
    c.setReason("a");
    await c.submit();
    expect(c.getState().message).toBe(text);
    expect(references.reload).toHaveBeenCalledTimes(reloads ? 1 : 0);
  });

  it("treats offline and thrown errors as retryable", async () => {
    const { c, archiveReference } = setup();
    archiveReference.mockResolvedValueOnce(fail(0, "OFFLINE")).mockRejectedValueOnce(new Error("x"));
    c.setReason("a");
    await c.submit();
    expect(c.getState().retryable).toBe(true);
    await c.submit();
    expect(c.getState().retryable).toBe(true);
    expect(c.getState().message).not.toContain("SERVER TEXT");
  });

  it("ignores late replies after dispose", async () => {
    const { c, archiveReference, references } = setup();
    let resolve!: (v: unknown) => void;
    archiveReference.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    c.setReason("a");
    const p = c.submit();
    c.dispose();
    resolve({ result: {} });
    await p;
    expect(references.reload).not.toHaveBeenCalled();
    expect(c.getState().done).toBe(false);
  });
});
