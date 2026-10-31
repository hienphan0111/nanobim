import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  POLL_MAX_MS,
  POLL_START_MS,
  SCAN_TIMEOUT_MS,
  SourceUploadController,
  type SourceUploadApi,
} from "./source-upload-controller.js";

const UUID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const P = UUID(100);
const JOB = UUID(1);
const REV = UUID(2);
const file = { handleId: "h1", name: "a.pdf", mimeType: "application/pdf", sizeBytes: 3 };
const asset = (state: string) => ({ assetId: UUID(3), sourceRevisionId: REV, sha256: "x", state, jobId: JOB });
const job = (state: string) => ({ jobId: JOB, state, progress: 0, correlationId: UUID(9) });
const fail = (statusCode: number, code: string, details?: Record<string, unknown>) => ({
  ok: false, statusCode, error: { code, message: `msg ${code}`, retryable: false, ...(details ? { details } : {}) },
});
const ok = (result: unknown) => ({ ok: true, statusCode: 200, result });

function setup(over: { pick?: unknown; upload?: unknown; finalize?: unknown; getJob?: unknown; cancelJob?: unknown } = {}) {
  const api = {
    assets: {
      pick: vi.fn().mockResolvedValue(over.pick ?? ok({ cancelled: false, file })),
      upload: vi.fn().mockResolvedValue(over.upload ?? ok({ uploadId: "u1", sha256: "abc", sizeBytes: 3 })),
    },
    shared: {
      finalizeUpload: vi.fn().mockResolvedValue(over.finalize ?? ok(asset("PROCESSING"))),
      getJob: vi.fn().mockResolvedValue(over.getJob ?? ok(job("RUNNING"))),
      cancelJob: vi.fn().mockResolvedValue(over.cancelJob ?? { ...ok(job("CANCEL_REQUESTED")), statusCode: 202, etag: '"e2"' }),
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
    expect(c.getState()).toMatchObject({ step: "failed", error: { code: "JOB_FAILED" }, asset: expect.anything() });
    const calls = api.shared.getJob.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api.shared.getJob).toHaveBeenCalledTimes(calls);
  });

  it("ends a polled PARTIAL job as failed with JOB_PARTIAL", async () => {
    const { api, c } = setup();
    api.shared.getJob.mockResolvedValue(ok(job("PARTIAL")));
    c.start();
    await flush();
    await vi.advanceTimersByTimeAsync(POLL_START_MS);
    expect(c.getState()).toMatchObject({ step: "failed", error: { code: "JOB_PARTIAL" }, asset: expect.anything() });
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

  describe("remote cancel", () => {
    const withEtag = (state: string, etag = '"e1"') => ({ ...ok(job(state)), etag });
    const stale = () => fail(409, "PRECONDITION_FAILED_STALE");
    const terminal409 = (state: string) => fail(409, "JOB_ALREADY_TERMINAL", { job: job(state) });
    const scanning = async (over: Parameters<typeof setup>[0] = {}) => {
      const t = setup({ getJob: withEtag("RUNNING"), ...over });
      t.c.start();
      await flush();
      return t;
    };
    const firstPoll = () => vi.advanceTimersByTimeAsync(POLL_START_MS);

    it("enables canCancelRemote only once a getJob etag is known", async () => {
      const { c } = await scanning();
      expect(c.getState().canCancelRemote).toBe(false);
      await firstPoll();
      expect(c.getState().canCancelRemote).toBe(true);
    });

    it("sends the etag, body and one intentId, with no Idempotency-Key", async () => {
      const { api, c } = await scanning();
      await firstPoll();
      await c.cancelProcessing("wrong file");
      expect(api.shared.cancelJob).toHaveBeenCalledWith(
        { path: { projectId: P, jobId: JOB }, header: { "If-Match": '"e1"' }, body: { reason: "wrong file" } },
        { intentId: "intent-2" },
      );
      expect(JSON.stringify(api.shared.cancelJob.mock.calls[0])).not.toMatch(/Idempotency-Key/);
    });

    it.each([[""], ["   "], ["x".repeat(2001)]])("rejects reason %#", async (reason) => {
      const { api, c } = await scanning();
      await firstPoll();
      const r = await c.cancelProcessing(reason);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.errors.length).toBeGreaterThan(0);
      expect(api.shared.cancelJob).not.toHaveBeenCalled();
    });

    it("ignores cancel before an etag is known and a second press while in flight", async () => {
      const t = await scanning();
      await t.c.cancelProcessing("r");
      expect(t.api.shared.cancelJob).not.toHaveBeenCalled();
      await firstPoll();
      let resolve!: (v: unknown) => void;
      t.api.shared.cancelJob.mockReturnValue(new Promise((r) => { resolve = r; }));
      const first = t.c.cancelProcessing("r");
      expect(t.c.getState().canCancelRemote).toBe(false);
      await t.c.cancelProcessing("r");
      expect(t.api.shared.cancelJob).toHaveBeenCalledTimes(1);
      resolve({ ...ok(job("CANCEL_REQUESTED")), etag: '"e2"' });
      await first;
    });

    it("keeps polling after 202 and ends in cancelled-remote on CANCELLED", async () => {
      const { api, c } = await scanning();
      await firstPoll();
      await c.cancelProcessing("r");
      expect(c.getState()).toMatchObject({ step: "scanning", canCancelRemote: false });
      api.shared.getJob.mockResolvedValue(withEtag("CANCELLED", '"e3"'));
      await vi.advanceTimersByTimeAsync(POLL_MAX_MS);
      expect(c.getState()).toMatchObject({ step: "cancelled-remote", asset: { jobId: JOB } });
    });

    it("keeps canCancelRemote false while CANCEL_REQUESTED is polled", async () => {
      const { c } = await scanning({ getJob: withEtag("CANCEL_REQUESTED") });
      await firstPoll();
      expect(c.getState()).toMatchObject({ step: "scanning", canCancelRemote: false });
    });

    it("still times out after a 202", async () => {
      const { c } = await scanning();
      await firstPoll();
      await c.cancelProcessing("r");
      await vi.advanceTimersByTimeAsync(SCAN_TIMEOUT_MS);
      expect(c.getState()).toMatchObject({ step: "failed", error: { code: "SCAN_TIMEOUT" } });
    });

    it.each([[503, "UNAVAILABLE"], [0, "OFFLINE"]])("reuses the intent after a retryable %s", async (status, code) => {
      const { api, c } = await scanning();
      await firstPoll();
      api.shared.cancelJob.mockResolvedValueOnce(fail(status, code));
      await c.cancelProcessing("r");
      expect(c.getState()).toMatchObject({ step: "scanning", canCancelRemote: true, error: { code: "CANCEL_RETRYABLE", retryable: true } });
      await c.cancelProcessing("r");
      const ids = api.shared.cancelJob.mock.calls.map((x) => x[1].intentId);
      expect(ids[1]).toBe(ids[0]);
      await vi.advanceTimersByTimeAsync(POLL_MAX_MS);
      expect(api.shared.getJob.mock.calls.length).toBeGreaterThan(1);
    });

    it("uses a new intent for a different reason", async () => {
      const { api, c } = await scanning();
      await firstPoll();
      api.shared.cancelJob.mockResolvedValue(fail(503, "UNAVAILABLE"));
      await c.cancelProcessing("a");
      await c.cancelProcessing("b");
      const ids = api.shared.cancelJob.mock.calls.map((x) => x[1].intentId);
      expect(ids[1]).not.toBe(ids[0]);
    });

    it.each([[409, stale()], [428, fail(428, "PRECONDITION_REQUIRED")]])("refreshes the etag once after %s", async (_s, reply) => {
      const { api, c } = await scanning();
      await firstPoll();
      api.shared.cancelJob.mockResolvedValueOnce(reply);
      api.shared.getJob.mockResolvedValue(withEtag("RUNNING", '"e9"'));
      const before = api.shared.getJob.mock.calls.length;
      await c.cancelProcessing("r");
      await flush();
      expect(api.shared.getJob).toHaveBeenCalledTimes(before + 1);
      expect(c.getState()).toMatchObject({ step: "scanning", canCancelRemote: true });
      await c.cancelProcessing("r");
      expect(api.shared.cancelJob.mock.calls[1]![0].header).toEqual({ "If-Match": '"e9"' });
      expect(api.shared.cancelJob.mock.calls[1]![1].intentId).not.toBe(api.shared.cancelJob.mock.calls[0]![1].intentId);
    });

    it.each([
      ["SUCCEEDED", "ready", { notice: "CANCEL_TOO_LATE" }],
      ["CANCELLED", "cancelled-remote", {}],
      ["FAILED", "failed", { error: { code: "JOB_FAILED" } }],
      ["PARTIAL", "failed", { error: { code: "JOB_PARTIAL" } }],
    ])("ends on JOB_ALREADY_TERMINAL %s", async (state, step, extra) => {
      const { api, c } = await scanning();
      await firstPoll();
      api.shared.cancelJob.mockResolvedValueOnce(terminal409(state));
      await c.cancelProcessing("r");
      expect(c.getState()).toMatchObject({ step, ...extra });
      const calls = api.shared.getJob.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(api.shared.getJob).toHaveBeenCalledTimes(calls);
    });

    it("ignores a JOB_ALREADY_TERMINAL job for another jobId and refreshes the etag instead", async () => {
      const { api, c } = await scanning();
      await firstPoll();
      api.shared.cancelJob.mockResolvedValueOnce(fail(409, "JOB_ALREADY_TERMINAL", { job: { ...job("SUCCEEDED"), jobId: UUID(9) } }));
      const before = api.shared.getJob.mock.calls.length;
      await c.cancelProcessing("r");
      await flush();
      expect(c.getState()).toMatchObject({ step: "scanning" });
      expect(api.shared.getJob).toHaveBeenCalledTimes(before + 1);
    });

    it("maps 403 to CANCEL_FORBIDDEN and stays scanning", async () => {
      const { api, c } = await scanning();
      await firstPoll();
      api.shared.cancelJob.mockResolvedValueOnce(fail(403, "FORBIDDEN"));
      await c.cancelProcessing("r");
      expect(c.getState()).toMatchObject({ step: "scanning", error: { code: "CANCEL_FORBIDDEN" } });
    });

    it("maps 404 to failed JOB_NOT_FOUND", async () => {
      const { api, c } = await scanning();
      await firstPoll();
      api.shared.cancelJob.mockResolvedValueOnce(fail(404, "NOT_FOUND"));
      await c.cancelProcessing("r");
      expect(c.getState()).toMatchObject({ step: "failed", error: { code: "JOB_NOT_FOUND" } });
    });

    it("copies no server message into state", async () => {
      const { api, c } = await scanning();
      await firstPoll();
      api.shared.cancelJob.mockResolvedValueOnce(fail(403, "FORBIDDEN"));
      await c.cancelProcessing("r");
      expect(JSON.stringify(c.getState())).not.toMatch(/msg /);
    });

    it("drops a cancel reply that arrives after cancel() or a new start()", async () => {
      for (const act of ["cancel", "start"] as const) {
        const { api, c } = await scanning();
        await firstPoll();
        let resolve!: (v: unknown) => void;
        api.shared.cancelJob.mockReturnValue(new Promise((r) => { resolve = r; }));
        const pending = c.cancelProcessing("r");
        c.cancel();
        if (act === "start") {
          api.shared.finalizeUpload.mockResolvedValue(ok(asset("READY")));
          c.start();
          await flush();
        }
        const before = c.getState();
        resolve(terminal409("SUCCEEDED"));
        await pending;
        expect(c.getState()).toBe(before);
      }
    });

    it("clears the etag on a new run", async () => {
      const { c } = await scanning();
      await firstPoll();
      c.cancel();
      c.start();
      await flush();
      expect(c.getState().canCancelRemote).toBe(false);
    });
  });
});
