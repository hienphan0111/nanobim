import { describe, expect, it, vi } from "vitest";
import { IssueFindingStatusController, type IssueFindingStatusApi } from "./issue-finding-status-controller.js";

const status = (issueId: string) => ({ issueId, findingId: "f", originRunId: "r", ruleId: "R", ruleVersion: 1, elementUniqueId: "e", latest: null });
const make = (fn: ReturnType<typeof vi.fn>, issueId = "i1", findingId: string | null = "f") =>
  new IssueFindingStatusController({ shared: { getIssueFindingStatus: fn } } as unknown as IssueFindingStatusApi, "p", issueId, findingId);

describe("IssueFindingStatusController", () => {
  it("makes no call without findingId", async () => {
    const fn = vi.fn();
    const c = make(fn, "i1", null);
    await c.load();
    expect(fn).not.toHaveBeenCalled();
    expect(c.getState()).toEqual({ kind: "idle" });
  });

  it("loads then reloads", async () => {
    const fn = vi.fn().mockResolvedValue({ result: status("i1") });
    const c = make(fn);
    await c.load();
    expect(c.getState()).toEqual({ kind: "loaded", status: status("i1") });
    await c.reload();
    expect(fn).toHaveBeenCalledTimes(2);
    expect(fn).toHaveBeenCalledWith({ path: { projectId: "p", issueId: "i1" } });
  });

  it("maps errors and 404", async () => {
    const fn = vi.fn()
      .mockResolvedValueOnce({ statusCode: 500, error: { code: "BOOM" } })
      .mockResolvedValueOnce({ statusCode: 404, error: { code: "NOT_FOUND" } })
      .mockRejectedValueOnce(new Error("x"));
    const c = make(fn);
    await c.load();
    expect(c.getState()).toEqual({ kind: "failed", errorKind: "BOOM" });
    await c.reload();
    expect(c.getState()).toEqual({ kind: "failed", errorKind: "NOT_FOUND" });
    await c.reload();
    expect(c.getState()).toEqual({ kind: "failed", errorKind: "REQUEST_FAILED" });
  });

  it("drops late replies after dispose and after a newer request", async () => {
    let first!: (v: unknown) => void;
    const fn = vi.fn()
      .mockReturnValueOnce(new Promise((r) => { first = r; }))
      .mockResolvedValueOnce({ result: status("i1") });
    const c = make(fn);
    const p1 = c.load();
    await c.reload();
    first({ statusCode: 500, error: { code: "LATE" } });
    await p1;
    expect(c.getState().kind).toBe("loaded");
    const d = make(vi.fn().mockResolvedValue({ result: status("i1") }));
    const p = d.load();
    d.dispose();
    await p;
    expect(d.getState()).toEqual({ kind: "loading" });
  });
});
