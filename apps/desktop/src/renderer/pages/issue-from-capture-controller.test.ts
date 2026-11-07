import { describe, expect, it, vi } from "vitest";
import { IssueFromCaptureController, type IssueFromCaptureApi, type IssueFromCaptureInput } from "./issue-from-capture-controller";

const P = "11111111-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";
const target = {
  context: { bindingId: "b1", sessionId: "s1", documentKey: "k1", epoch: 3, revitBuild: "25.0" },
  viewUniqueId: "v1",
  elementUniqueIds: ["e1"],
};
const capture = { id: "local1", imageSha256: "h", capturedAt: "2026-11-07T00:00:00Z", sourceKind: "REVIT_CAPTURE", target };
const values = { title: "T", description: "D", severity: "HIGH" as const, assigneeId: USER, dueDate: "" };
const INPUT = { projectId: P, capture, values } as unknown as IssueFromCaptureInput;
const ok = (result: unknown) => ({ ok: true, statusCode: 200, result }) as never;
const fail = (statusCode: number, code: string) => ({ ok: false, statusCode, error: { code } }) as never;

function setup() {
  const upload = vi.fn<IssueFromCaptureApi["assets"]["uploadViewpointImage"]>(async () => ok({ uploadId: "u1", sha256: "s", sizeBytes: 5 }));
  const finalize = vi.fn<IssueFromCaptureApi["shared"]["finalizeUpload"]>(async () => ok({ sourceRevisionId: "rev1" }));
  const createViewpoint = vi.fn<IssueFromCaptureApi["shared"]["createViewpoint"]>(async () => ok({ id: "svp1" }));
  const createIssue = vi.fn<IssueFromCaptureApi["shared"]["createIssue"]>(async () => ok({ id: "i1", title: "T" }));
  let n = 0;
  const c = new IssueFromCaptureController(
    { assets: { uploadViewpointImage: upload }, shared: { finalizeUpload: finalize, createViewpoint, createIssue } },
    () => `n${++n}`,
  );
  return { c, upload, finalize, createViewpoint, createIssue };
}

describe("IssueFromCaptureController", () => {
  it("runs the four calls in order with exact bodies", async () => {
    const s = setup();
    await s.c.submit(INPUT);
    expect(s.upload).toHaveBeenCalledWith({ projectId: P, viewpointId: "local1" }, { intentId: "n1" });
    expect(s.finalize).toHaveBeenCalledWith({ path: { projectId: P, uploadId: "u1" }, body: { sha256: "s", sizeBytes: 5 } }, { intentId: "n2" });
    expect(s.createViewpoint).toHaveBeenCalledWith(
      { path: { projectId: P }, body: { imageRevisionId: "rev1", imageSha256: "h", capturedAt: capture.capturedAt, sourceKind: "REVIT_CAPTURE", target } },
      { intentId: "n3" },
    );
    expect(s.createIssue).toHaveBeenCalledWith(
      {
        path: { projectId: P },
        body: { title: "T", description: "D", severity: "HIGH", assigneeId: USER, source: { kind: "MODEL", bindingId: "b1" }, viewpointId: "svp1" },
      },
      { intentId: "n4" },
    );
    expect(s.createViewpoint.mock.calls[0]![0].body.target).toEqual(target);
    for (const fn of [s.upload, s.finalize, s.createViewpoint, s.createIssue]) {
      expect(JSON.stringify(fn.mock.calls)).not.toContain("Idempotency-Key");
    }
    expect(s.c.getState()).toMatchObject({ kind: "done" });
  });

  it("resumes from the failed step with the same intent ids", async () => {
    const s = setup();
    s.createViewpoint.mockResolvedValueOnce(fail(503, "UNAVAILABLE"));
    await s.c.submit(INPUT);
    expect(s.c.getState()).toEqual({ kind: "failed", step: 3, errorKind: "UNAVAILABLE", canRetry: true });
    await s.c.retry();
    expect(s.upload).toHaveBeenCalledTimes(1);
    expect(s.finalize).toHaveBeenCalledTimes(1);
    expect(s.createViewpoint).toHaveBeenCalledTimes(2);
    expect(s.createViewpoint.mock.calls[1]).toEqual(s.createViewpoint.mock.calls[0]);
    expect(s.c.getState().kind).toBe("done");
  });

  it("rebuilds only step 4 with a new intent when values change", async () => {
    const s = setup();
    s.createIssue.mockResolvedValueOnce(fail(409, "CONFLICT"));
    await s.c.submit(INPUT);
    await s.c.submit({ ...INPUT, values: { ...values, title: "T2" } });
    expect(s.createViewpoint).toHaveBeenCalledTimes(1);
    expect(s.createIssue.mock.calls[1]![1]).toEqual({ intentId: "n5" });
    expect(s.createIssue.mock.calls[1]![0].body.title).toBe("T2");
    expect(s.createIssue.mock.calls[1]![0].body.viewpointId).toBe("svp1");
  });

  it("uses edited form values when resuming after a failure before step 4", async () => {
    const s = setup();
    s.finalize.mockResolvedValueOnce(fail(503, "UNAVAILABLE"));
    await s.c.submit(INPUT);
    await s.c.submit({ ...INPUT, values: { ...values, title: "T2" } });
    expect(s.upload).toHaveBeenCalledTimes(1);
    expect(s.finalize.mock.calls[1]).toEqual(s.finalize.mock.calls[0]);
    expect(s.createIssue).toHaveBeenCalledTimes(1);
    expect(s.createIssue.mock.calls[0]![0].body.title).toBe("T2");
    expect(s.createIssue.mock.calls[0]![1]).toEqual({ intentId: "n4" });
  });

  it("sends nothing and notifies field errors for invalid form values", async () => {
    const s = setup();
    const listener = vi.fn();
    s.c.subscribe(listener);
    await s.c.submit({ ...INPUT, values: { ...values, title: "" } });
    expect(s.upload).not.toHaveBeenCalled();
    expect(s.c.getFieldErrors()).toHaveProperty("/title");
    expect(listener).toHaveBeenCalled();
    expect(s.c.getState()).toEqual({ kind: "idle" });
  });

  it("offers no retry after step-1 NOT_FOUND or step-3 VIEWPOINT_IMAGE_INVALID", async () => {
    const a = setup();
    a.upload.mockResolvedValueOnce(fail(404, "NOT_FOUND"));
    await a.c.submit(INPUT);
    expect(a.c.getState()).toMatchObject({ kind: "failed", step: 1, canRetry: false });
    await a.c.retry();
    expect(a.upload).toHaveBeenCalledTimes(1);
    const b = setup();
    b.createViewpoint.mockResolvedValueOnce(fail(422, "VIEWPOINT_IMAGE_INVALID"));
    await b.c.submit(INPUT);
    expect(b.c.getState()).toMatchObject({ kind: "failed", step: 3, canRetry: false });
  });

  it("ignores a late reply after reset", async () => {
    const s = setup();
    let release!: () => void;
    s.finalize.mockImplementationOnce(() => new Promise((r) => { release = () => r(ok({ sourceRevisionId: "rev1" })); }));
    const p = s.c.submit(INPUT);
    await vi.waitFor(() => expect(s.finalize).toHaveBeenCalled());
    s.c.reset();
    release();
    await p;
    expect(s.createViewpoint).not.toHaveBeenCalled();
    expect(s.c.getState()).toEqual({ kind: "idle" });
  });

  it("makes submit while running and double retry single calls", async () => {
    const s = setup();
    let release!: () => void;
    s.upload.mockImplementationOnce(() => new Promise((r) => { release = () => r(ok({ uploadId: "u1", sha256: "s", sizeBytes: 5 })); }));
    const p = s.c.submit(INPUT);
    void s.c.submit(INPUT);
    release();
    await p;
    expect(s.upload).toHaveBeenCalledTimes(1);

    const t = setup();
    t.finalize.mockResolvedValueOnce(fail(503, "X"));
    await t.c.submit(INPUT);
    await Promise.all([t.c.retry(), t.c.retry()]);
    expect(t.finalize).toHaveBeenCalledTimes(2);
  });
});
