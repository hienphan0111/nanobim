import { describe, expect, it, vi } from "vitest";
import { FocusController, localFocusSend, serverFocusSend, type FocusApi, type FocusFrame, type FocusInput, type ServerFocusApi } from "./focus-controller";
import type { RevitContext } from "./revit-connection-controller";

const P = "11111111-1111-4111-8111-111111111111";
const ctx: RevitContext = { bindingId: "00000000-0000-4000-8000-000000000001", sessionId: "00000000-0000-4000-8000-000000000002", documentKey: "k1", epoch: 3, revitBuild: "25.0" };
const INPUT: FocusInput = { projectId: P, viewpointId: "vp1", viewName: "Level 1", context: ctx };
const base = { bridgeVersion: 1, requestId: "r", rendererSessionId: "rs", method: "local.focusViewpoint" } as const;
// Unknown overrides deliberately exercise malformed replies in the validation tests.
const applied = (over: Record<string, unknown> = {}): Extract<Awaited<ReturnType<FocusApi["focusViewpoint"]>>, { ok: true }> =>
  ({
    ...base, ok: true, statusCode: 200,
    result: { operationId: "00000000-0000-4000-8000-000000000010", state: "APPLIED", actualContext: ctx, actualViewUniqueId: "v1", selectedUniqueIds: ["a", "b"], warnings: [], ...over },
  });
const fail = (code: string): Extract<FocusFrame, { ok: false }> =>
  ({ ...base, ok: false, statusCode: 409, error: { code, message: "x", correlationId: "c", retryable: false } });

function setup() {
  const focusViewpoint = vi.fn<FocusApi["focusViewpoint"]>(async () => applied());
  let n = 0;
  const c = new FocusController({ send: localFocusSend({ focusViewpoint }), newIntentId: () => `i${++n}` });
  return { c, focusViewpoint };
}

describe("FocusController", () => {
  it("sends the request verbatim and shows success after APPLIED", async () => {
    const s = setup();
    s.focusViewpoint.mockResolvedValueOnce(applied({ warnings: ["CAMERA_NOT_RESTORED", "x"] }));
    await s.c.focus(INPUT);
    const [req, opts] = s.focusViewpoint.mock.calls[0]!;
    expect(req).toEqual({ path: { projectId: P }, header: {}, body: { viewpointId: "vp1", expectedContext: ctx } });
    expect(opts).toEqual({ intentId: "i1" });
    expect(JSON.stringify(req)).not.toContain("Idempotency-Key");
    expect(s.c.getState()).toEqual({
      kind: "success",
      lines: ["Đã mở view Level 1 trong Revit, chọn 2 phần tử.", "Chưa khôi phục được góc nhìn 3D; đã mở đúng view."],
    });
  });

  it("retries a transport failure once with the same intentId", async () => {
    const s = setup();
    s.focusViewpoint.mockRejectedValueOnce(new Error("down"));
    await s.c.focus(INPUT);
    expect(s.focusViewpoint).toHaveBeenCalledTimes(2);
    expect(s.focusViewpoint.mock.calls[1]![1]).toEqual({ intentId: "i1" });
    expect(s.c.getState().kind).toBe("success");
  });

  it("shows an error after a second transport failure", async () => {
    const s = setup();
    s.focusViewpoint.mockRejectedValue(new Error("down"));
    await s.c.focus(INPUT);
    expect(s.focusViewpoint).toHaveBeenCalledTimes(2);
    expect(s.c.getState().kind).toBe("error");
  });

  it("never retries an agent error reply", async () => {
    const s = setup();
    s.focusViewpoint.mockResolvedValueOnce(fail("FOCUS_FAILED"));
    await s.c.focus(INPUT);
    expect(s.focusViewpoint).toHaveBeenCalledTimes(1);
    expect(s.c.getState()).toEqual({ kind: "error", message: "View đã chụp không còn trong model hoặc không mở được." });
  });

  it("treats a non-APPLIED or invalid reply as a generic error", async () => {
    const s = setup();
    s.focusViewpoint.mockResolvedValueOnce(applied({ state: "ACCEPTED" }));
    await s.c.focus(INPUT);
    expect(s.c.getState().kind).toBe("error");
    s.focusViewpoint.mockResolvedValueOnce(applied({ actualViewUniqueId: undefined }));
    await s.c.focus(INPUT);
    expect(s.c.getState().kind).toBe("error");
  });

  it("ignores a focus while busy", async () => {
    const s = setup();
    const first = s.c.focus(INPUT);
    await s.c.focus(INPUT);
    await first;
    expect(s.focusViewpoint).toHaveBeenCalledTimes(1);
  });

  it("drops a reply after reset()", async () => {
    const s = setup();
    const p = s.c.focus(INPUT);
    s.c.reset();
    await p;
    expect(s.c.getState()).toEqual({ kind: "idle" });
  });
});

describe("FocusController injected send", () => {
  it("calls the injected send with the input and an intentId, never api.local", async () => {
    const send = vi.fn(async () => applied());
    const c = new FocusController({ send, newIntentId: () => "i9" });
    await c.focus(INPUT);
    expect(send).toHaveBeenCalledWith(INPUT, "i9");
    expect(c.getState().kind).toBe("success");
  });

  it("issue variant sends exactly {projectId, viewpointId, expectedContext} and shows issue wording", async () => {
    const focusServerViewpoint = vi.fn<ServerFocusApi["focusServerViewpoint"]>(async () =>
      ({ ...applied(), method: "desktop.focusServerViewpoint" }));
    const c = new FocusController({ send: serverFocusSend({ focusServerViewpoint }), newIntentId: () => "i1", variant: "issue" });
    const { viewName: _v, ...noName } = INPUT;
    await c.focus(noName);
    expect(focusServerViewpoint.mock.calls).toStrictEqual([[{ projectId: P, viewpointId: "vp1", expectedContext: ctx }]]);
    expect(c.getState()).toEqual({ kind: "success", lines: ["Đã mở view trong Revit, chọn 2 phần tử."] });
  });

  it("issue variant retries a transport failure once and maps errors", async () => {
    const focusServerViewpoint = vi.fn<ServerFocusApi["focusServerViewpoint"]>()
      .mockRejectedValueOnce(new Error("down"))
      .mockResolvedValueOnce(fail("CONTEXT_MISMATCH"));
    const c = new FocusController({ send: serverFocusSend({ focusServerViewpoint }), newIntentId: () => "i1", variant: "issue" });
    await c.focus(INPUT);
    expect(focusServerViewpoint).toHaveBeenCalledTimes(2);
    expect(c.getState()).toEqual({ kind: "error", message: "Mở model của issue này trong Revit rồi thử lại." });
  });

  it("failWithoutSend shows the issue text with zero sends and invalidates a pending reply", async () => {
    let release: (v: FocusFrame) => void = () => {};
    const send = vi.fn(() => new Promise<FocusFrame>((r) => { release = r; }));
    const c = new FocusController({ send, newIntentId: () => "i1", variant: "issue" });
    const p = c.focus(INPUT);
    c.failWithoutSend("CONTEXT_MISMATCH");
    release(applied());
    await p;
    expect(send).toHaveBeenCalledTimes(1);
    expect(c.getState()).toEqual({ kind: "error", message: "Mở model của issue này trong Revit rồi thử lại." });
    const idle = vi.fn();
    const c2 = new FocusController({ send: idle, newIntentId: () => "i1", variant: "issue" });
    c2.failWithoutSend("CONTEXT_MISMATCH");
    expect(idle).not.toHaveBeenCalled();
  });
});
