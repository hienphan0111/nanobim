import { describe, expect, it, vi } from "vitest";
import { FocusController, type FocusApi, type FocusInput } from "./focus-controller";
import type { RevitContext } from "./revit-connection-controller";

const P = "11111111-1111-4111-8111-111111111111";
const ctx: RevitContext = { bindingId: "00000000-0000-4000-8000-000000000001", sessionId: "00000000-0000-4000-8000-000000000002", documentKey: "k1", epoch: 3, revitBuild: "25.0" };
const INPUT: FocusInput = { projectId: P, viewpointId: "vp1", viewName: "Level 1", context: ctx };
const base = { bridgeVersion: 1, requestId: "r", rendererSessionId: "rs", method: "local.focusViewpoint" } as const;
const applied = (over: Record<string, unknown> = {}) =>
  ({
    ...base, ok: true, statusCode: 200,
    result: { operationId: "00000000-0000-4000-8000-000000000010", state: "APPLIED", actualContext: ctx, actualViewUniqueId: "v1", selectedUniqueIds: ["a", "b"], warnings: [], ...over },
  }) as never;
const fail = (code: string) =>
  ({ ...base, ok: false, statusCode: 409, error: { code, message: "x", correlationId: "c", retryable: false } }) as never;

function setup() {
  const focusViewpoint = vi.fn<FocusApi["focusViewpoint"]>(async () => applied());
  let n = 0;
  const c = new FocusController({ api: { focusViewpoint }, newIntentId: () => `i${++n}` });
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
