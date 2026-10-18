import { describe, expect, it } from "vitest";
import { createJobTracker } from "./job-tracker.js";
import type { Job } from "./job-view.js";

const ID = "00000000-0000-4000-8000-000000000013";
const job = (state: Job["state"], progress = 0, jobId = ID): Job => ({
  jobId,
  state,
  progress,
  correlationId: "00000000-0000-4000-8000-000000000010",
});

describe("createJobTracker", () => {
  it("rejects an out-of-order reply", () => {
    const t = createJobTracker(ID);
    const t1 = t.beginPoll();
    const t2 = t.beginPoll();
    expect(t.accept(t2, job("RUNNING", 0.5))).toBe(true);
    expect(t.accept(t1, job("QUEUED"))).toBe(false);
    expect(t.current()?.state).toBe("RUNNING");
  });

  it("rejects regression from a terminal state and stops polling", () => {
    const t = createJobTracker(ID);
    expect(t.shouldPoll()).toBe(true);
    expect(t.accept(t.beginPoll(), job("SUCCEEDED", 1))).toBe(true);
    expect(t.shouldPoll()).toBe(false);
    expect(t.accept(t.beginPoll(), job("RUNNING", 0.5))).toBe(false);
    expect(t.current()?.state).toBe("SUCCEEDED");
  });

  it("rejects another jobId and schema-invalid jobs", () => {
    const t = createJobTracker(ID);
    expect(t.accept(t.beginPoll(), job("RUNNING", 0, "00000000-0000-4000-8000-000000000099"))).toBe(false);
    expect(t.accept(t.beginPoll(), job("RUNNING", 1.5))).toBe(false);
    expect(t.accept(t.beginPoll(), null)).toBe(false);
    expect(t.current()).toBeUndefined();
  });

  it("keeps CANCEL_REQUESTED non-terminal", () => {
    const t = createJobTracker(ID);
    expect(t.accept(t.beginPoll(), job("CANCEL_REQUESTED"))).toBe(true);
    expect(t.shouldPoll()).toBe(true);
  });

  it("isolates accepted server state from mutations to replies and current snapshots", () => {
    const t = createJobTracker(ID);
    const reply = job("SUCCEEDED", 1);
    expect(t.accept(t.beginPoll(), reply)).toBe(true);
    reply.state = "RUNNING";
    expect(t.current()?.state).toBe("SUCCEEDED");
    const snapshot = t.current();
    if (!snapshot) throw new Error("expected current job");
    snapshot.state = "RUNNING";
    snapshot.progress = 1.5;
    expect(t.current()).toMatchObject({ state: "SUCCEEDED", progress: 1 });
    expect(t.shouldPoll()).toBe(false);
    expect(t.accept(t.beginPoll(), job("RUNNING"))).toBe(false);
  });

  it("rejects tokens that were never issued", () => {
    const t = createJobTracker(ID);
    expect(t.accept(5, job("RUNNING"))).toBe(false);
  });
});
