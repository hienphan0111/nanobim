import { describe, expect, it, vi } from "vitest";
import { SnapshotPublishController, type SnapshotPublishApi, type SnapshotPublishInput } from "./snapshot-publish-controller";

type Frame = Awaited<ReturnType<SnapshotPublishApi["publishSnapshot"]>>;
const base = { bridgeVersion: 1, requestId: "r", rendererSessionId: "rs", method: "desktop.publishSnapshot" } as const;
const INPUT = {
  projectId: "p",
  snapshotId: "s",
  expectedContext: { bindingId: "b", sessionId: "s", documentKey: "k", epoch: 1, revitBuild: "25" },
  scope: { kind: "EXPLICIT_IDS", elementRefs: ["a"], includeLinks: false, scopeHash: "h" },
  fields: ["builtin:ALL_MODEL_MARK"],
} satisfies SnapshotPublishInput;
const ok = { ...base, ok: true, statusCode: 200, result: { id: "x", state: "COMPLETE", elementCount: 1 } } as unknown as Frame;
const fail = (code: string) =>
  ({ ...base, ok: false, statusCode: 409, error: { code, message: "m", correlationId: "c", retryable: false } }) as Frame;

function deferred() {
  let resolve!: (f: Frame) => void;
  const promise = new Promise<Frame>((r) => (resolve = r));
  return { promise, resolve };
}

describe("SnapshotPublishController", () => {
  it("publishes and ignores a second call while PUBLISHING", async () => {
    const d = deferred();
    const publishSnapshot = vi.fn<SnapshotPublishApi["publishSnapshot"]>(() => d.promise);
    const c = new SnapshotPublishController({ publishSnapshot });
    const p1 = c.publish(INPUT);
    await c.publish(INPUT);
    expect(c.getState().kind).toBe("PUBLISHING");
    d.resolve(ok);
    await p1;
    expect(publishSnapshot).toHaveBeenCalledTimes(1);
    expect(publishSnapshot).toHaveBeenCalledWith(INPUT);
    expect(c.getState().kind).toBe("PUBLISHED");
    await c.publish(INPUT);
    expect(publishSnapshot).toHaveBeenCalledTimes(2);
  });

  it("drops a late reply after reset", async () => {
    const d = deferred();
    const c = new SnapshotPublishController({ publishSnapshot: () => d.promise });
    const p = c.publish(INPUT);
    c.reset("next");
    d.resolve(ok);
    await p;
    expect(c.getState()).toEqual({ kind: "IDLE" });
  });

  it("skips a same-key reset while IDLE but still resets a same-key PUBLISHED state", async () => {
    const c = new SnapshotPublishController({ publishSnapshot: async () => ok });
    c.reset("k");
    const l = vi.fn();
    c.subscribe(l);
    c.reset("k");
    expect(l).not.toHaveBeenCalled();
    await c.publish(INPUT);
    c.reset("k");
    expect(c.getState()).toEqual({ kind: "IDLE" });
  });

  it("reports error codes and transport failures", async () => {
    const publishSnapshot = vi.fn<SnapshotPublishApi["publishSnapshot"]>();
    const c = new SnapshotPublishController({ publishSnapshot });
    publishSnapshot.mockResolvedValueOnce(fail("SNAPSHOT_STALE"));
    await c.publish(INPUT);
    expect(c.getState()).toEqual({ kind: "FAILED", code: "SNAPSHOT_STALE" });
    publishSnapshot.mockRejectedValueOnce(new Error("x"));
    await c.publish(INPUT);
    expect(c.getState()).toEqual({ kind: "FAILED", code: "AGENT_UNAVAILABLE" });
  });

  it("notifies subscribers", async () => {
    const c = new SnapshotPublishController({ publishSnapshot: async () => ok });
    const l = vi.fn();
    c.subscribe(l);
    await c.publish(INPUT);
    expect(l).toHaveBeenCalledTimes(2);
  });
});
