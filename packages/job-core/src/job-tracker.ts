import { validate } from "@mach-bim/contracts/browser";
import { isTerminalState } from "./job-view.js";
import type { Job } from "./job-view.js";

export interface JobTracker {
  readonly jobId: string;
  /** Returns a new monotonic token; pass it back to accept() with the reply. */
  beginPoll(): number;
  /** True when the reply was applied; false when it is stale, foreign, invalid or regressive. */
  accept(token: number, job: unknown): boolean;
  current(): Job | undefined;
  shouldPoll(): boolean;
}

/** Keeps the last accepted server job. A local timeout never touches it. */
export function createJobTracker(jobId: string): JobTracker {
  let issued = 0;
  let lastToken = 0;
  let last: Job | undefined;

  return {
    jobId,
    beginPoll() {
      issued += 1;
      return issued;
    },
    accept(token, job) {
      if (!Number.isInteger(token) || token < 1 || token > issued || token < lastToken) return false;
      if (!validate("job", job).ok) return false;
      const next = job as Job;
      if (next.jobId !== jobId) return false;
      if (last && isTerminalState(last.state) && !isTerminalState(next.state)) return false;
      lastToken = token;
      // Keep server state isolated from later edits to the reply or a UI snapshot.
      last = structuredClone(next);
      return true;
    },
    current: () => last === undefined ? undefined : structuredClone(last),
    shouldPoll: () => !(last && isTerminalState(last.state)),
  };
}
