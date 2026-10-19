import { describe, expect, it, vi } from "vitest";
import { DocumentDownloadController } from "./document-download-controller.js";

const deferred = () => {
  let resolve!: (v: unknown) => void;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};
const make = () => {
  const exp = vi.fn();
  return { exp, c: new DocumentDownloadController({ assets: { export: exp } } as never, "p1", "rev9") };
};
const err = (statusCode: number, code: string) => ({ statusCode, error: { code } });

describe("DocumentDownloadController", () => {
  it("blocks direct downloads without changing state, then sends once on manual retry", async () => {
    let allowed = false;
    const exp = vi.fn().mockResolvedValue({ result: { cancelled: false, saved: true } });
    const c = new DocumentDownloadController({ assets: { export: exp } }, "p1", "rev9", () => allowed);
    const before = c.getState();
    await c.download();
    expect(exp).not.toHaveBeenCalled();
    expect(c.getState()).toBe(before);
    allowed = true;
    expect(exp).not.toHaveBeenCalled();
    await c.download();
    expect(exp).toHaveBeenCalledTimes(1);
    expect(c.getState().status).toBe("saved");
  });

  it("sends exactly projectId and the source revision id", async () => {
    const { c, exp } = make();
    exp.mockResolvedValue({ result: { cancelled: false, saved: true } });
    await c.download();
    expect(exp).toHaveBeenCalledWith({ projectId: "p1", assetRevisionId: "rev9" });
    expect(c.getState()).toEqual({ status: "saved", error: null });
  });

  it("maps cancelled to cancelled without an error", async () => {
    const { c, exp } = make();
    exp.mockResolvedValue({ result: { cancelled: true, saved: false } });
    await c.download();
    expect(c.getState()).toEqual({ status: "cancelled", error: null });
  });

  it("maps an error frame to its code and a rejection to REQUEST_FAILED", async () => {
    const { c, exp } = make();
    exp.mockResolvedValueOnce(err(403, "FORBIDDEN"));
    await c.download();
    expect(c.getState()).toEqual({ status: "error", error: "FORBIDDEN" });
    exp.mockRejectedValueOnce(new Error("x"));
    await c.download();
    expect(c.getState()).toEqual({ status: "error", error: "REQUEST_FAILED" });
  });

  it("sends no second call while saving", async () => {
    const { c, exp } = make();
    const d = deferred();
    exp.mockReturnValue(d.promise);
    const first = c.download();
    await c.download();
    expect(exp).toHaveBeenCalledTimes(1);
    expect(c.getState().status).toBe("saving");
    d.resolve({ result: { cancelled: false, saved: true } });
    await first;
    expect(c.getState().status).toBe("saved");
  });

  it("ignores a reply after dispose", async () => {
    const { c, exp } = make();
    const d = deferred();
    exp.mockReturnValue(d.promise);
    const p = c.download();
    c.dispose();
    d.resolve({ result: { cancelled: false, saved: true } });
    await p;
    expect(c.getState().status).toBe("saving");
  });

  it("treats 409 EXPORT_IN_PROGRESS as inProgress and allows a new call", async () => {
    const { c, exp } = make();
    exp.mockResolvedValueOnce(err(409, "EXPORT_IN_PROGRESS"));
    await c.download();
    expect(c.getState()).toEqual({ status: "inProgress", error: null });
    exp.mockResolvedValueOnce({ result: { cancelled: false, saved: true } });
    await c.download();
    expect(exp).toHaveBeenCalledTimes(2);
    expect(c.getState().status).toBe("saved");
  });

  it("maps 429 IPC_LIMIT_EXCEEDED to the another-export message", async () => {
    const { c, exp } = make();
    exp.mockResolvedValue(err(429, "IPC_LIMIT_EXCEEDED"));
    await c.download();
    expect(c.getState()).toEqual({ status: "error", error: "Đang có một file khác được xuất, thử lại sau" });
  });
});
