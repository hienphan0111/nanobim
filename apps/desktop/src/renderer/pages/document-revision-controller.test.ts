import { describe, expect, it, vi } from "vitest";
import { DocumentRevisionController, type DocumentRevisionApi } from "./document-revision-controller.js";
import type { DocumentDto } from "./document-detail-controller.js";

const P = "p1";
const doc: DocumentDto = {
  id: "d1", projectId: P, code: "A-01", name: "n", kind: "DRAWING", sourceRevisionId: "r", currentRevisionId: "r",
  calcRunId: null, ownerId: "owner-1", revision: 1, state: "READY",
};
const file = { handleId: "h1", name: "a.pdf", mimeType: "application/pdf", sizeBytes: 3 };
const asset = { assetId: "a1", sourceRevisionId: "s1", sha256: "abc", state: "READY", jobId: "j1" };
const ok = (result: unknown, statusCode = 200) => ({ ok: true, statusCode, result });
const fail = (statusCode: number, code: string, extra: Record<string, unknown> = {}) => ({
  ok: false, statusCode, error: { code, message: `raw ${code}`, retryable: false, ...extra },
});
const deferred = () => {
  let resolve!: (v: unknown) => void;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

function setup(over: { create?: unknown; etag?: string | null; canSubmit?: () => boolean } = {}) {
  const api = {
    assets: {
      pick: vi.fn().mockResolvedValue(ok({ cancelled: false, file })),
      upload: vi.fn().mockResolvedValue(ok({ uploadId: "u1", sha256: "abc", sizeBytes: 3 })),
    },
    shared: {
      finalizeUpload: vi.fn().mockResolvedValue(ok(asset, 202)),
      getJob: vi.fn(),
      createDocumentRevision: vi.fn().mockResolvedValue(over.create ?? ok({ id: "rev2" }, 201)),
    },
  };
  const detailState = { document: doc as DocumentDto | null, etag: (over.etag === undefined ? 'W/"e1"' : over.etag) as string | null };
  const detail = {
    getState: () => detailState,
    reload: vi.fn().mockImplementation(async () => { detailState.etag = 'W/"e2"'; }),
  };
  const onRevised = vi.fn();
  let n = 0;
  const c = new DocumentRevisionController(api as unknown as DocumentRevisionApi, detail, P, onRevised, { newIntentId: () => `intent-${++n}`, ...(over.canSubmit ? { canSubmit: over.canSubmit } : {}) });
  return { api, detail, detailState, onRevised, c };
}
const flush = () => new Promise((r) => setTimeout(r, 0));
const send = async (c: DocumentRevisionController, label = " v2 ", date = "") => {
  c.setField("revisionLabel", label);
  if (date) c.setField("effectiveDate", date);
  c.submit();
  await flush();
};

describe("DocumentRevisionController", () => {
  it("uploads then creates the revision with If-Match, the owner and the trimmed label", async () => {
    const { api, detail, onRevised, c } = setup();
    await send(c, " v2 ", "2026-10-23");
    expect(api.shared.createDocumentRevision).toHaveBeenCalledTimes(1);
    expect(api.shared.createDocumentRevision).toHaveBeenCalledWith(
      {
        path: { projectId: P },
        header: { "If-Match": 'W/"e1"' },
        body: { documentId: "d1", assetId: "a1", revisionLabel: "v2", ownerId: "owner-1", sha256: "abc", uploadId: "u1", effectiveDate: "2026-10-23" },
      },
      { intentId: "intent-2" },
    );
    expect(detail.reload).toHaveBeenCalledTimes(1);
    expect(onRevised).toHaveBeenCalledTimes(1);
    expect(c.getState()).toMatchObject({ created: true, error: null, values: { revisionLabel: "", effectiveDate: "" } });
  });

  it("omits effectiveDate when empty", async () => {
    const { api, c } = setup();
    await send(c);
    expect(api.shared.createDocumentRevision.mock.calls[0]![0].body).not.toHaveProperty("effectiveDate");
  });

  it.each([
    ["stale 409", fail(409, "PRECONDITION_FAILED_STALE")],
    ["428", fail(428, "PRECONDITION_REQUIRED")],
  ])("%s reloads, keeps the label and asset, and resubmits with the new ETag without re-uploading", async (_n, frame) => {
    const { api, detail, onRevised, c } = setup({ create: frame });
    await send(c);
    expect(detail.reload).toHaveBeenCalledTimes(1);
    expect(onRevised).not.toHaveBeenCalled();
    expect(c.getState()).toMatchObject({ values: { revisionLabel: " v2 " }, uploaded: true, error: null, fieldErrors: {} });
    api.shared.createDocumentRevision.mockResolvedValue(ok({ id: "rev2" }, 201));
    c.submit();
    await flush();
    expect(api.assets.upload).toHaveBeenCalledTimes(1);
    expect(api.assets.pick).toHaveBeenCalledTimes(1);
    expect(api.shared.createDocumentRevision).toHaveBeenCalledTimes(2);
    expect(api.shared.createDocumentRevision.mock.calls[1]![0].header).toEqual({ "If-Match": 'W/"e2"' });
    expect(api.shared.createDocumentRevision.mock.calls[1]![1]).not.toEqual(api.shared.createDocumentRevision.mock.calls[0]![1]);
    expect(c.getState().created).toBe(true);
  });

  it("shows a label conflict as a field error without reloading", async () => {
    const { detail, c } = setup({ create: fail(409, "DOCUMENT_REVISION_LABEL_CONFLICT") });
    await send(c);
    expect(c.getState().fieldErrors).toEqual({ "/revisionLabel": "DOCUMENT_REVISION_LABEL_CONFLICT" });
    expect(detail.reload).not.toHaveBeenCalled();
  });

  it.each([
    ["success", ok({ id: "rev2" }, 201)],
    ["stale", fail(409, "PRECONDITION_FAILED_STALE")],
    ["missing precondition", fail(428, "PRECONDITION_REQUIRED")],
  ])("blocks another submission throughout the %s reload", async (_name, frame) => {
    const { api, detail, c } = setup({ create: frame });
    let finishReload!: () => void;
    detail.reload.mockImplementation(() => new Promise<void>((resolve) => { finishReload = resolve; }));
    await send(c);
    expect(c.getState().creating).toBe(true);
    c.setField("revisionLabel", "another");
    c.submit();
    expect(api.shared.createDocumentRevision).toHaveBeenCalledTimes(1);
    expect(api.assets.pick).toHaveBeenCalledTimes(1);
    finishReload();
    await flush();
    expect(c.getState().creating).toBe(false);
  });

  it("revalidates the label and captures the latest document when retrying an upload", async () => {
    const { api, detailState, c } = setup();
    api.assets.upload.mockResolvedValueOnce(fail(502, "UPLOAD_TRANSPORT_FAILED"));
    await send(c);
    c.setField("revisionLabel", "   ");
    c.retryUpload();
    expect(api.assets.upload).toHaveBeenCalledTimes(1);
    expect(c.getState().fieldErrors).toEqual({ "/revisionLabel": "REQUIRED" });
    c.setField("revisionLabel", "v2");
    detailState.etag = null;
    c.retryUpload();
    expect(api.assets.upload).toHaveBeenCalledTimes(1);
    detailState.etag = 'W/"fresh"';
    detailState.document = { ...doc, ownerId: "owner-2" };
    c.retryUpload();
    await flush();
    expect(api.assets.pick).toHaveBeenCalledTimes(1);
    expect(api.shared.createDocumentRevision).toHaveBeenCalledWith(
      expect.objectContaining({ header: { "If-Match": 'W/"fresh"' }, body: expect.objectContaining({ ownerId: "owner-2", revisionLabel: "v2" }) }),
      expect.anything(),
    );
  });

  it("keeps the uploaded asset if the network becomes unavailable during upload", async () => {
    let online = true;
    const { api, c } = setup({ canSubmit: () => online });
    const d = deferred();
    api.shared.finalizeUpload.mockReturnValue(d.promise);
    await send(c);
    online = false;
    d.resolve(ok(asset, 202));
    await flush();
    expect(api.shared.createDocumentRevision).not.toHaveBeenCalled();
    expect(c.getState().uploaded).toBe(true);
    online = true;
    c.submit();
    await flush();
    expect(api.shared.createDocumentRevision).toHaveBeenCalledTimes(1);
    expect(api.assets.upload).toHaveBeenCalledTimes(1);
  });

  it("maps 422 field errors from error.fieldErrors", async () => {
    const { c } = setup({ create: fail(422, "VALIDATION_FAILED", { fieldErrors: [{ path: "/effectiveDate", code: "format" }, { path: "/ownerId", code: "x" }] }) });
    await send(c);
    expect(c.getState().fieldErrors).toEqual({ "/effectiveDate": "format" });
  });

  it("does nothing without an ETag", async () => {
    const { api, c } = setup({ etag: null });
    await send(c);
    expect(api.assets.pick).not.toHaveBeenCalled();
    expect(c.getState().upload.step).toBe("idle");
  });

  it("requires a non-blank label and sends nothing", async () => {
    const { api, c } = setup();
    await send(c, "   ");
    expect(c.getState().fieldErrors).toEqual({ "/revisionLabel": "REQUIRED" });
    expect(api.assets.pick).not.toHaveBeenCalled();
  });

  it("reports a REJECTED source and drops the asset", async () => {
    const { c } = setup({ create: fail(409, "SOURCE_NOT_READY", { details: { state: "REJECTED" } }) });
    await send(c);
    expect(c.getState()).toMatchObject({ error: { code: "SOURCE_REJECTED" }, uploaded: false });
  });

  it("surfaces an UPLOAD_* failure code", async () => {
    const { api, c } = setup();
    api.assets.upload.mockResolvedValue(fail(502, "UPLOAD_TRANSPORT_FAILED"));
    await send(c);
    expect(c.getState().error).toEqual({ code: "UPLOAD_TRANSPORT_FAILED" });
    expect(api.shared.createDocumentRevision).not.toHaveBeenCalled();
  });

  it.each(["FAILED", "PARTIAL"])("ends failed and never creates a revision when the scan job is %s", async (state) => {
    vi.useFakeTimers();
    try {
      const { api, c } = setup();
      const jobId = "00000000-0000-4000-8000-000000000001";
      api.shared.finalizeUpload.mockResolvedValue(ok({ ...asset, assetId: "00000000-0000-4000-8000-000000000003", sourceRevisionId: "00000000-0000-4000-8000-000000000002", jobId, state: "PROCESSING" }, 202));
      api.shared.getJob.mockResolvedValue(ok({ jobId, state, progress: 0, correlationId: "00000000-0000-4000-8000-000000000009", error: { code: "X", message: "m", correlationId: "00000000-0000-4000-8000-000000000009", retryable: false } }));
      c.setField("revisionLabel", "v2");
      c.submit();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(c.getState().error).toEqual({ code: `JOB_${state}` });
      expect(c.getState().upload.step).toBe("failed");
      expect(api.shared.createDocumentRevision).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends one request on a double submit and respects canSubmit", async () => {
    const d = deferred();
    const { api, c } = setup({ create: d.promise });
    c.setField("revisionLabel", "v2");
    c.submit();
    c.submit();
    await flush();
    c.submit();
    expect(api.shared.createDocumentRevision).toHaveBeenCalledTimes(1);
    expect(c.getState().creating).toBe(true);
    d.resolve(ok({ id: "r" }, 201));
    await flush();
    const off = new DocumentRevisionController(api as never, { getState: () => ({ document: doc, etag: "e" }), reload: vi.fn() }, P, vi.fn(), { canSubmit: () => false });
    off.setField("revisionLabel", "x");
    off.submit();
    expect(api.assets.pick).toHaveBeenCalledTimes(1);
  });

  it("ignores a late reply after dispose", async () => {
    const d = deferred();
    const { detail, onRevised, c } = setup({ create: d.promise });
    await send(c);
    c.dispose();
    d.resolve(ok({ id: "r" }, 201));
    await flush();
    expect(detail.reload).not.toHaveBeenCalled();
    expect(onRevised).not.toHaveBeenCalled();
    expect(c.getState().created).toBe(false);
  });
});
