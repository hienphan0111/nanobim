import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  POLL_MAX_MS,
  POLL_START_MS,
  SCAN_TIMEOUT_MS,
  SourceUploadController,
  type SourceUploadApi,
} from "./source-upload-controller.js";

const P = "p1";
const UUID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const JOB = UUID(1);
const REV = UUID(2);
const file = { handleId: "h1", name: "a.pdf", mimeType: "application/pdf", sizeBytes: 3 };
const asset = (state: string) => ({ assetId: UUID(3), sourceRevisionId: REV, sha256: "x", state, jobId: JOB });
const job = (state: string) => ({ jobId: JOB, state, progress: 0, correlationId: UUID(9) });
const fail = (statusCode: number, code: string, details?: Record<string, unknown>) => ({
  ok: false, statusCode, error: { code, message: `msg ${code}`, retryable: false, ...(details ? { details } : {}) },
});
const ok = (result: unknown) => ({ ok: true, statusCode: 200, result });

function setup(over: { pick?: unknown; upload?: unknown; finalize?: unknown; getJob?: unknown } = {}) {
  const api = {
    assets: {
      pick: vi.fn().mockResolvedValue(over.pick ?? ok({ cancelled: false, file })),
      upload: vi.fn().mockResolvedValue(over.upload ?? ok({ uploadId: "u1", sha256: "abc", sizeBytes: 3 })),
    },
    shared: {
      finalizeUpload: vi.fn().mockResolvedValue(over.finalize ?? ok(asset("PROCESSING"))),
      getJob: vi.fn().mockResolvedValue(over.getJob ?? ok(job("RUNNING"))),
    },
  };
  let n = 0;
  const c = new SourceUploadController(api as unknown as SourceUploadApi, P, { newIntentId: () => `intent-${++n}` });
  const steps: string[] = [];
  c.subscribe(() => steps.push(c.getState().step));
  return { api, c, steps };
}
const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("SourceUploadController", () => {
  it("walks pick → upload → finalize → scanning → ready", async () => {
    const { api, c, steps } = setup();
    c.start();
    await flush();
    expect(steps).toEqual(["picking", "uploading", "finalizing", "scanning"]);
    expect(api.assets.pick).toHaveBeenCalledWith({ projectId: P, purpose: "DOCUMENT" });
    expect(api.assets.upload).toHaveBeenCalledWith({ projectId: P, handleId: "h1", purpose: "DESIGN_DOCUMENT" });
    expect(api.shared.finalizeUpload).toHaveBeenCalledWith(
      { path: { projectId: P, uploadId: "u1" }, body: { sha256: "abc", sizeBytes: 3 } },
      { intentId: "intent-1" },
    );
    api.shared.getJob.mockResolvedValue(ok(job("SUCCEEDED")));
    await vi.advanceTimersByTimeAsync(POLL_START_MS);
    expect(c.getState()).toEqual({
      step: "ready",
      asset: { uploadId: "u1", sha256: "abc", assetId: UUID(3), sourceRevisionId: REV, jobId: JOB, state: "PROCESSING" },
    });
    expect(JSON.stringify(c.getState())).not.toMatch(/uploadUrl/);
  });

  it("finishes immediately when finalize already says READY", async () => {
    const { api, c } = setup({ finalize: ok(asset("READY")) });
    c.start();
    await flush();
    expect(c.getState().step).toBe("ready");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(api.shared.getJob).not.toHaveBeenCalled();
  });

  it("returns to idle when the pick is cancelled", async () => {
    const { api, c } = setup({ pick: ok({ cancelled: true, file: null }) });
    c.start();
    await flush();
    expect(c.getState()).toEqual({ step: "idle" });
    expect(api.assets.upload).not.toHaveBeenCalled();
  });

  it.each([
    ["UPLOAD_HANDLE_INVALID", 410],
    ["UPLOAD_FILE_CHANGED", 409],
    ["UPLOAD_TRANSPORT_FAILED", 502],
  ])("fails with %s", async (code, status) => {
    const { api, c } = setup({ upload: fail(status, code) });
    c.start();
    await flush();
    expect(c.getState()).toMatchObject({ step: "failed", error: { code } });
    expect(api.shared.finalizeUpload).not.toHaveBeenCalled();
  });

  it("keeps the backendCode of UPLOAD_REJECTED", async () => {
    const { c } = setup({ upload: fail(422, "UPLOAD_REJECTED", { backendCode: "UPLOAD_TOO_LARGE" }) });
    c.start();
    await flush();
    expect(c.getState().error).toEqual({ code: "UPLOAD_REJECTED", message: "msg UPLOAD_REJECTED", backendCode: "UPLOAD_TOO_LARGE" });
  });

  it("fails on pick and finalize errors and on a thrown call", async () => {
    const a = setup({ pick: fail(500, "BOOM") });
    a.c.start();
    await flush();
    expect(a.c.getState()).toMatchObject({ step: "failed", error: { code: "BOOM" } });
    const b = setup({ finalize: fail(409, "UPLOAD_NOT_FOUND") });
    b.c.start();
    await flush();
    expect(b.c.getState()).toMatchObject({ step: "failed", error: { code: "UPLOAD_NOT_FOUND" } });
    const d = setup();
    d.api.assets.upload.mockRejectedValue(new Error("x"));
    d.c.start();
    await flush();
    expect(d.c.getState()).toMatchObject({ step: "failed", error: { code: "REQUEST_FAILED" } });
  });

  it("retries a transport failure at upload with the same handle and a new intent", async () => {
    const { api, c } = setup({ upload: fail(502, "UPLOAD_TRANSPORT_FAILED") });
    c.start();
    await flush();
    api.assets.upload.mockResolvedValue(ok({ uploadId: "u2", sha256: "abc", sizeBytes: 3 }));
    api.shared.finalizeUpload.mockResolvedValue(ok(asset("READY")));
    c.retryUpload();
    await flush();
    expect(api.assets.pick).toHaveBeenCalledTimes(1);
    expect(api.assets.upload).toHaveBeenCalledTimes(2);
    expect(api.assets.upload.mock.calls[1]![0]).toMatchObject({ handleId: "h1" });
    expect(api.shared.finalizeUpload).toHaveBeenCalledWith(expect.anything(), { intentId: "intent-1" });
    expect(c.getState().step).toBe("ready");
  });

  it("does not retry other errors", async () => {
    const { api, c } = setup({ upload: fail(410, "UPLOAD_HANDLE_INVALID") });
    c.start();
    await flush();
    c.retryUpload();
    await flush();
    expect(api.assets.upload).toHaveBeenCalledTimes(1);
  });

  it("starts one run for a double start", async () => {
    const { api, c } = setup();
    c.start();
    c.start();
    await flush();
    expect(api.assets.pick).toHaveBeenCalledTimes(1);
  });

  it("backs off from 1 s to 5 s and stops polling once terminal", async () => {
    const { api, c } = setup();
    c.start();
    await flush();
    await vi.advanceTimersByTimeAsync(POLL_START_MS - 1);
    expect(api.shared.getJob).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(api.shared.getJob).toHaveBeenCalledTimes(1);
    expect(api.shared.getJob).toHaveBeenCalledWith({ path: { projectId: P, jobId: JOB } });
    await vi.advanceTimersByTimeAsync(2_000); // second poll after 2 s
    expect(api.shared.getJob).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(api.shared.getJob).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(POLL_MAX_MS * 2); // capped at 5 s
    expect(api.shared.getJob).toHaveBeenCalledTimes(5);
    api.shared.getJob.mockResolvedValue(ok(job("FAILED")));
    await vi.advanceTimersByTimeAsync(POLL_MAX_MS);
    expect(c.getState().step).toBe("ready");
    const calls = api.shared.getJob.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api.shared.getJob).toHaveBeenCalledTimes(calls);
  });

  it("re-polls at once for source.ready of the same revision and ignores others", async () => {
    const { api, c } = setup();
    c.start();
    await flush();
    c.notifySourceReady(UUID(77));
    await flush();
    expect(api.shared.getJob).not.toHaveBeenCalled();
    api.shared.getJob.mockResolvedValue(ok(job("SUCCEEDED")));
    c.notifySourceReady(REV);
    await flush();
    expect(api.shared.getJob).toHaveBeenCalledTimes(1);
    expect(c.getState().step).toBe("ready");
  });

  it("keeps polling through transient errors but fails on a client error", async () => {
    const a = setup({ getJob: fail(503, "UNAVAILABLE") });
    a.c.start();
    await flush();
    await vi.advanceTimersByTimeAsync(POLL_START_MS);
    expect(a.c.getState().step).toBe("scanning");
    const b = setup({ getJob: fail(404, "NOT_FOUND") });
    b.c.start();
    await flush();
    await vi.advanceTimersByTimeAsync(POLL_START_MS);
    expect(b.c.getState()).toMatchObject({ step: "failed", error: { code: "NOT_FOUND" } });
  });

  it("fails with SCAN_TIMEOUT after 5 minutes and stops polling", async () => {
    const { api, c } = setup();
    c.start();
    await flush();
    await vi.advanceTimersByTimeAsync(SCAN_TIMEOUT_MS);
    expect(c.getState()).toMatchObject({ step: "failed", error: { code: "SCAN_TIMEOUT" } });
    const calls = api.shared.getJob.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api.shared.getJob).toHaveBeenCalledTimes(calls);
  });

  it("ignores a late reply after cancel() and stops polling", async () => {
    let resolve!: (v: unknown) => void;
    const { api, c } = setup();
    api.assets.upload.mockReturnValue(new Promise((r) => { resolve = r; }));
    c.start();
    await flush();
    c.cancel();
    expect(c.getState()).toEqual({ step: "cancelled" });
    resolve(ok({ uploadId: "u1", sha256: "abc", sizeBytes: 3 }));
    await flush();
    expect(c.getState()).toEqual({ step: "cancelled" });
    expect(api.shared.finalizeUpload).not.toHaveBeenCalled();
  });

  it("cancel() during scanning and dispose() stop polling", async () => {
    const a = setup();
    a.c.start();
    await flush();
    a.c.cancel();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(a.api.shared.getJob).not.toHaveBeenCalled();
    const b = setup();
    b.c.start();
    await flush();
    b.c.dispose();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(b.api.shared.getJob).not.toHaveBeenCalled();
  });

  it("can start again after cancel", async () => {
    const { api, c } = setup({ finalize: ok(asset("READY")) });
    c.start();
    c.cancel();
    c.start();
    await flush();
    expect(c.getState().step).toBe("ready");
    expect(api.assets.pick).toHaveBeenCalledTimes(2);
  });
});
