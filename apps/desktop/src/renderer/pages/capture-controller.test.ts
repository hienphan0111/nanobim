import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { CaptureController, type CaptureApi, type CaptureInput } from "./capture-controller";
import { snapshotScopeHash } from "./snapshot-scope-hash";
import type { RevitContext } from "./revit-connection-controller";

const P = "11111111-1111-4111-8111-111111111111";
const ctx: RevitContext = { bindingId: "b1", sessionId: "s1", documentKey: "k1", epoch: 3, revitBuild: "25.0" };
const INPUT: CaptureInput = { projectId: P, context: ctx, activeView: { uniqueId: "v1", name: "Level 1" }, includeSelection: false };
const frameBase = { bridgeVersion: 1, requestId: "r", rendererSessionId: "rs" } as const;
const fail = (statusCode: number, code: string) => ({
  ...frameBase, method: "x", ok: false as const, statusCode,
  error: { code, message: "x", correlationId: "c", retryable: false },
});
const vp = { id: "vp1", imageRevisionId: "r1", imageSha256: "h", capturedAt: "2026-11-06T00:00:00Z", sourceKind: "REVIT_CAPTURE" };
const img = { viewpointId: "vp1", mediaType: "image/png", sha256: "h", byteLength: 3, imageUrl: "app://mach-bim/__viewpoint-image/u", expiresAt: "2026-11-07T00:00:00Z" };
const okCapture = () => ({ ...frameBase, method: "local.captureViewpoint", ok: true, statusCode: 200, result: vp }) as never;
const okImage = () => ({ ...frameBase, method: "local.getViewpointImage", ok: true, statusCode: 200, result: img }) as never;

function setup() {
  const captureViewpoint = vi.fn<CaptureApi["captureViewpoint"]>(async () => okCapture());
  const getViewpointImage = vi.fn<CaptureApi["getViewpointImage"]>(async () => okImage());
  let n = 0;
  const c = new CaptureController({ api: { captureViewpoint, getViewpointImage }, newIntentId: () => `i${++n}` });
  return { c, captureViewpoint, getViewpointImage };
}

describe("CaptureController", () => {
  it.each([false, true])("builds the request verbatim (includeSelection=%s)", async (includeSelection) => {
    const s = setup();
    await s.c.capture({ ...INPUT, includeSelection });
    const kind = includeSelection ? "SELECTED_ELEMENTS" : "ACTIVE_VIEW";
    const scopeHash = await snapshotScopeHash({ kind, elementRefs: [], includeLinks: false, fields: [] });
    const [req, opts] = s.captureViewpoint.mock.calls[0]!;
    expect(req.path).toEqual({ projectId: P });
    expect(req.header).toEqual({});
    expect(req.body).toEqual({
      expectedContext: ctx,
      viewUniqueId: "v1",
      scope: { kind, elementRefs: [], includeLinks: false, scopeHash },
    });
    expect(opts).toEqual({ intentId: "i1" });
    expect(JSON.stringify(req)).not.toContain("Idempotency-Key");
  });

  it("fetches the image only after a successful capture, then is done", async () => {
    const s = setup();
    await s.c.capture(INPUT);
    expect(s.getViewpointImage).toHaveBeenCalledWith({ path: { projectId: P, viewpointId: "vp1" } });
    expect(s.c.getState()).toMatchObject({ kind: "done", viewName: "Level 1" });
    const st = s.c.getState();
    if (st.kind === "done") expect(st.image.imageUrl).toBe(img.imageUrl);
  });

  it("does not fetch the image when the capture fails", async () => {
    const s = setup();
    s.captureViewpoint.mockResolvedValueOnce(fail(409, "SNAPSHOT_STALE") as never);
    await s.c.capture(INPUT);
    expect(s.getViewpointImage).not.toHaveBeenCalled();
    expect(s.c.getState()).toEqual({ kind: "error", errorKind: "SNAPSHOT_STALE" });
  });

  it("maps image failure to an error and shows no viewpoint", async () => {
    const s = setup();
    s.getViewpointImage.mockResolvedValueOnce(fail(404, "NOT_FOUND") as never);
    await s.c.capture(INPUT);
    expect(s.c.getState()).toEqual({ kind: "error", errorKind: "NOT_FOUND" });
  });

  it.each([
    [400, "WHATEVER", "INVALID"],
    [500, "WHATEVER", "UNKNOWN"],
    [403, "CAPABILITY_NOT_ENABLED", "SIGNED_OUT"],
    [504, "DEADLINE_EXCEEDED", "DEADLINE_EXCEEDED"],
    [422, "CAPTURE_FAILED", "CAPTURE_FAILED"],
    [409, "CONTEXT_MISMATCH", "CONTEXT_MISMATCH"],
    [409, "REVIT_BUSY", "REVIT_BUSY"],
    [422, "SCOPE_UNSUPPORTED", "SCOPE_UNSUPPORTED"],
    [409, "LOCAL_HANDSHAKE_REQUIRED", "LOCAL_HANDSHAKE_REQUIRED"],
    [403, "DEVICE_NOT_ENROLLED", "DEVICE_NOT_ENROLLED"],
    [503, "AGENT_UNAVAILABLE", "AGENT_UNAVAILABLE"],
  ])("maps %i %s to %s", async (status, code, kind) => {
    const s = setup();
    s.captureViewpoint.mockResolvedValueOnce(fail(status, code) as never);
    await s.c.capture(INPUT);
    expect(s.c.getState()).toEqual({ kind: "error", errorKind: kind });
  });

  it("maps a rejected bridge call to AGENT_UNAVAILABLE", async () => {
    const s = setup();
    s.captureViewpoint.mockRejectedValueOnce(new Error("ipc"));
    await s.c.capture(INPUT);
    expect(s.c.getState()).toEqual({ kind: "error", errorKind: "AGENT_UNAVAILABLE" });
  });

  it("is a no-op while capturing", async () => {
    const s = setup();
    const first = s.c.capture(INPUT);
    await s.c.capture(INPUT);
    await first;
    expect(s.captureViewpoint).toHaveBeenCalledTimes(1);
  });

  it("ignores a late capture reply after reset", async () => {
    const s = setup();
    let release!: () => void;
    s.captureViewpoint.mockImplementationOnce(() => new Promise((r) => { release = () => r(okCapture()); }));
    const p = s.c.capture(INPUT);
    await vi.waitFor(() => expect(s.captureViewpoint).toHaveBeenCalled());
    s.c.reset();
    release();
    await p;
    expect(s.getViewpointImage).not.toHaveBeenCalled();
    expect(s.c.getState()).toEqual({ kind: "idle" });
  });

  it("ignores a late image reply after reset", async () => {
    const s = setup();
    let release!: () => void;
    s.getViewpointImage.mockImplementationOnce(() => new Promise((r) => { release = () => r(okImage()); }));
    const p = s.c.capture(INPUT);
    await vi.waitFor(() => expect(s.getViewpointImage).toHaveBeenCalled());
    s.c.reset();
    release();
    await p;
    expect(s.c.getState()).toEqual({ kind: "idle" });
  });

  it("reset clears a done result and allows a new capture", async () => {
    const s = setup();
    await s.c.capture(INPUT);
    s.c.reset();
    expect(s.c.getState()).toEqual({ kind: "idle" });
    await s.c.capture(INPUT);
    expect(s.captureViewpoint).toHaveBeenCalledTimes(2);
  });

  it("is browser-safe", () => {
    const src = readFileSync(new URL("./capture-controller.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/node:/);
    expect(src).not.toContain("Idempotency-Key");
  });
});
