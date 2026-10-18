import { describe, expect, it } from "vitest";
import { jobDisplay } from "./job-view.js";

describe("jobDisplay", () => {
  it.each([
    ["QUEUED", false, false, true],
    ["RUNNING", false, false, true],
    ["CANCEL_REQUESTED", false, false, false],
    ["SUCCEEDED", true, true, false],
    ["PARTIAL", true, false, false],
    ["FAILED", true, false, false],
    ["CANCELLED", true, false, false],
  ] as const)("%s", (state, terminal, complete, cancellable) => {
    const d = jobDisplay({ state, progress: 1 });
    expect(d).toMatchObject({ state, terminal, complete, cancellable, labelKey: `job.state.${state}` });
  });

  it("rounds the server progress without smoothing", () => {
    expect(jobDisplay({ state: "RUNNING", progress: 0.456 }).progressPercent).toBe(46);
    expect(jobDisplay({ state: "PARTIAL", progress: 1 }).progressPercent).toBe(100);
  });
});
