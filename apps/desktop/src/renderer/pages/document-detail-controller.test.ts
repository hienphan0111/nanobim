import { describe, expect, it, vi } from "vitest";
import { DocumentDetailController, type DocumentDto } from "./document-detail-controller.js";

const P = "p1";
const D = "d1";
const dto = (over: Partial<DocumentDto> = {}): DocumentDto => ({
  id: D,
  projectId: P,
  code: "A-01",
  name: "n",
  kind: "DRAWING",
  sourceRevisionId: "r",
  currentRevisionId: "r",
  calcRunId: null,
  ownerId: "o",
  revision: 1,
  state: "READY",
  ...over,
});
const deferred = () => {
  let resolve!: (v: unknown) => void;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};
const make = () => {
  const getDocument = vi.fn();
  return { getDocument, c: new DocumentDetailController({ shared: { getDocument } }, P, D) };
};

describe("DocumentDetailController", () => {
  it("loads the document with the ids", async () => {
    const { c, getDocument } = make();
    getDocument.mockResolvedValue({ result: dto() });
    await c.load();
    expect(getDocument).toHaveBeenCalledWith({ path: { projectId: P, documentId: D } });
    expect(c.getState()).toEqual({ status: "ready", document: dto(), etag: null, error: null });
  });

  it("keeps the etag byte for byte and keep-reload leaves the document shown", async () => {
    const { c, getDocument } = make();
    getDocument.mockResolvedValue({ result: dto(), etag: 'W/"a b"' });
    await c.load();
    expect(c.getState().etag).toBe('W/"a b"');
    const d = deferred();
    getDocument.mockReturnValue(d.promise);
    const p = c.load(true);
    expect(c.getState()).toMatchObject({ status: "ready", etag: 'W/"a b"' });
    d.resolve({ result: dto({ revision: 2 }), etag: '"n"' });
    await p;
    expect(c.getState()).toMatchObject({ document: dto({ revision: 2 }), etag: '"n"' });
  });

  it("surfaces an error frame code and REQUEST_FAILED on rejection", async () => {
    const { c, getDocument } = make();
    getDocument.mockResolvedValueOnce({ error: { code: "NOT_FOUND" } });
    await c.load();
    expect(c.getState()).toMatchObject({ status: "error", error: "NOT_FOUND" });
    getDocument.mockRejectedValueOnce(new Error("boom"));
    await c.load();
    expect(c.getState()).toMatchObject({ status: "error", error: "REQUEST_FAILED" });
  });

  it("applies only the later of two overlapping loads", async () => {
    const { c, getDocument } = make();
    const a = deferred();
    const b = deferred();
    getDocument.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    const p1 = c.load();
    const p2 = c.load();
    b.resolve({ result: dto({ name: "new" }) });
    await p2;
    a.resolve({ result: dto({ name: "old" }) });
    await p1;
    expect(c.getState().document?.name).toBe("new");
  });

  it("ignores a reply after dispose", async () => {
    const { c, getDocument } = make();
    const a = deferred();
    getDocument.mockReturnValue(a.promise);
    const listener = vi.fn();
    c.subscribe(listener);
    const p = c.load();
    listener.mockClear();
    const before = c.getState();
    c.dispose();
    a.resolve({ result: dto() });
    await p;
    expect(listener).not.toHaveBeenCalled();
    expect(c.getState()).toBe(before);
  });

  it("treats a mismatched id or projectId as INVALID_RESPONSE", async () => {
    for (const over of [{ id: "other" }, { projectId: "other" }]) {
      const { c, getDocument } = make();
      getDocument.mockResolvedValue({ result: dto(over) });
      await c.load();
      expect(c.getState()).toEqual({ status: "error", document: null, etag: null, error: "INVALID_RESPONSE" });
    }
  });
});
