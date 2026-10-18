import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";

export type Job = BridgeResult<"shared.getJob">;
export type JobState = Job["state"];

export interface JobDisplay {
  state: JobState;
  terminal: boolean;
  /** True only for SUCCEEDED: PARTIAL, FAILED and CANCELLED never read as a finished scan. */
  complete: boolean;
  cancellable: boolean;
  progressPercent: number;
  labelKey: `job.state.${JobState}`;
}

const TERMINAL: ReadonlySet<JobState> = new Set(["SUCCEEDED", "PARTIAL", "FAILED", "CANCELLED"]);
const CANCELLABLE: ReadonlySet<JobState> = new Set(["QUEUED", "RUNNING"]);

export function isTerminalState(state: JobState): boolean {
  return TERMINAL.has(state);
}

/** Display facts for a server-owned job; the server value is shown as-is, never smoothed. */
export function jobDisplay(job: Pick<Job, "state" | "progress">): JobDisplay {
  return {
    state: job.state,
    terminal: TERMINAL.has(job.state),
    complete: job.state === "SUCCEEDED",
    cancellable: CANCELLABLE.has(job.state),
    progressPercent: Math.round(job.progress * 100),
    labelKey: `job.state.${job.state}`,
  };
}
