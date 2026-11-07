import { describe, expect, it, vi } from "vitest";
import { IssueImageController } from "./issue-image-controller.js";

const P = "p1";
const V = "00000000-0000-4000-8000-0000000000d1";
const URL1 = "app://mach-bim/__viewpoint-image/00000000-0000-4000-8000-0000000000d1";
const ok = { result: { imageUrl: URL1 } };
const notReady = { statusCode: 409, error: { code: "SOURCE_NOT_READY" } };
const deferred = () => {
  let resolve!: (v: unknown) => void;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};
const make = () => {
  const getViewpointImage = vi.fn();
  return { getViewpointImage, c: new IssueImageController({ assets: { getViewpointImage } } as never) };
};

describe("IssueImageController", () => {
  it("starts idle and makes no call", () => {
    const { c, getViewpointImage } = make();
    expect(c.getState()).toEqual({ kind: "idle" });
    expect(getViewpointImage).not.toHaveBeenCalled();
  });

  it("loads the url from the bridge", async () => {
    const { c, getViewpointImage } = make();
    getViewpointImage.mockResolvedValue(ok);
    const p = c.load(P, V);
    expect(c.getState()).toEqual({ kind: "loading" });
    await p;
    expect(getViewpointImage).toHaveBeenCalledWith({ projectId: P, viewpointId: V });
    expect(c.getState()).toEqual({ kind: "ready", url: URL1 });
  });

  it("maps SOURCE_NOT_READY to notReady and other errors to error", async () => {
    const { c, getViewpointImage } = make();
    getViewpointImage.mockResolvedValueOnce(notReady);
    await c.load(P, V);
    expect(c.getState()).toEqual({ kind: "notReady" });
    getViewpointImage.mockResolvedValueOnce({ statusCode: 404, error: { code: "NOT_FOUND" } });
    await c.reload();
    expect(c.getState()).toEqual({ kind: "error" });
    getViewpointImage.mockRejectedValueOnce(new Error("boom"));
    await c.reload();
    expect(c.getState()).toEqual({ kind: "error" });
  });

  it("reload retries and does not poll", async () => {
    vi.useFakeTimers();
    try {
      const { c, getViewpointImage } = make();
      getViewpointImage.mockResolvedValueOnce(notReady).mockResolvedValueOnce(ok);
      await c.load(P, V);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(getViewpointImage).toHaveBeenCalledTimes(1);
      await c.reload();
      expect(getViewpointImage).toHaveBeenCalledTimes(2);
      expect(c.getState()).toEqual({ kind: "ready", url: URL1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops a late reply when another viewpoint is loaded", async () => {
    const { c, getViewpointImage } = make();
    const first = deferred();
    getViewpointImage.mockReturnValueOnce(first.promise).mockResolvedValueOnce({ result: { imageUrl: "app://second" } });
    const p1 = c.load(P, V);
    await c.load(P, "other");
    first.resolve(ok);
    await p1;
    expect(c.getState()).toEqual({ kind: "ready", url: "app://second" });
  });

  it("drops replies after dispose", async () => {
    const { c, getViewpointImage } = make();
    const d = deferred();
    getViewpointImage.mockReturnValueOnce(d.promise);
    const p = c.load(P, V);
    c.dispose();
    d.resolve(ok);
    await p;
    expect(c.getState()).toEqual({ kind: "loading" });
  });
});
