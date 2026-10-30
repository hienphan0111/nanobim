import { describe, expect, it, vi } from "vitest";
import { DocumentPagesController } from "./document-pages-controller.js";

const page = (i: number) => ({ pageIndex: i, width: 595, height: 842, rotation: 0, state: "READY" });
const ok = (rev: string, n: number) => ({ ok: true, statusCode: 200, result: { documentRevisionId: rev, pages: Array.from({ length: n }, (_, i) => page(i + 1)) } });
const fail = (statusCode: number, code: string) => ({ ok: false, statusCode, error: { code, message: "raw", retryable: false } });
const make = (get: ReturnType<typeof vi.fn>, state = "READY", rev = "r1") =>
  new DocumentPagesController({ shared: { getDocumentPages: get } } as never, "p", "d", rev, state);

describe("DocumentPagesController", () => {
  it("requests with currentRevisionId for a READY document", async () => {
    const get = vi.fn().mockResolvedValue(ok("r1", 3));
    const c = make(get);
    await c.load();
    expect(get).toHaveBeenCalledOnce();
    expect(get).toHaveBeenCalledWith({ path: { projectId: "p", revisionId: "r1" } });
    expect(c.getState()).toMatchObject({ status: "ready", visible: 3, total: 3 });
  });

  it("sends nothing for a non-READY document", async () => {
    const get = vi.fn();
    const c = make(get, "PROCESSING");
    await c.load();
    expect(get).not.toHaveBeenCalled();
    expect(c.getState().status).toBe("not-ready");
  });

  it("pages client-side by 200", async () => {
    const c = make(vi.fn().mockResolvedValue(ok("r1", 450)));
    await c.load();
    expect(c.getState()).toMatchObject({ visible: 200, total: 450 });
    c.showMore();
    expect(c.getState()).toMatchObject({ visible: 400 });
    c.showMore();
    expect(c.getState()).toMatchObject({ visible: 450 });
    c.showMore();
    expect(c.getState()).toMatchObject({ visible: 450 });
  });

  it("maps empty and errors", async () => {
    const get = vi.fn().mockResolvedValueOnce(ok("r1", 0));
    const c = make(get);
    await c.load();
    expect(c.getState().status).toBe("empty");
    get.mockResolvedValueOnce(fail(409, "SOURCE_NOT_READY"));
    await c.load();
    expect(c.getState().status).toBe("not-ready");
    get.mockResolvedValueOnce(fail(404, "NOT_FOUND"));
    await c.load();
    expect(c.getState().status).toBe("not-found");
    get.mockResolvedValueOnce(fail(503, "UNAVAILABLE"));
    await c.load();
    expect(c.getState().status).toBe("retryable-error");
    get.mockRejectedValueOnce(new Error("offline"));
    await c.load();
    expect(c.getState().status).toBe("retryable-error");
    get.mockResolvedValueOnce(ok("r1", 1));
    await c.reload();
    expect(c.getState().status).toBe("ready");
  });

  it("drops a manifest for another revision and a superseded reply", async () => {
    const c = make(vi.fn().mockResolvedValue(ok("other", 2)));
    await c.load();
    expect(c.getState().status).toBe("loading");

    let resolveFirst!: (v: unknown) => void;
    const get = vi.fn()
      .mockReturnValueOnce(new Promise((r) => { resolveFirst = r; }))
      .mockResolvedValueOnce(ok("r1", 5));
    const d = make(get);
    const first = d.load();
    await d.load();
    resolveFirst(ok("r1", 1));
    await first;
    expect(d.getState()).toMatchObject({ status: "ready", total: 5 });
  });

  it("drops replies after dispose", async () => {
    let resolve!: (v: unknown) => void;
    const c = make(vi.fn().mockReturnValue(new Promise((r) => { resolve = r; })));
    const p = c.load();
    c.dispose();
    resolve(ok("r1", 1));
    await p;
    expect(c.getState().status).toBe("loading");
  });
});
