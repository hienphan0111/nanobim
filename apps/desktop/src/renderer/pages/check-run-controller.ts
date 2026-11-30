import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import {
  buildCancelJobPayload,
  buildGetJobPayload,
  createJobTracker,
  jobDisplay,
  type JobDisplay,
  type JobState,
  type JobTracker,
} from "@mach-bim/job-core";
import { checkRunBanner, checkRunErrorMessage, checkRunMessages } from "./check-run-messages";

export type CheckRunApi = {
  shared: Pick<
    BridgeApi["shared"],
    "startCheck" | "getJob" | "cancelJob" | "getCheckRun" | "listCheckRuns" | "listFindings"
  >;
};
export type CheckRun = BridgeResult<"shared.getCheckRun">;
export type CheckFinding = BridgeResult<"shared.listFindings">["items"][number];
export type CheckSnapshot = Pick<BridgeResult<"desktop.publishSnapshot">, "id" | "scope" | "bindingId">;
export type StatusFilter = "FAIL" | "NOT_EVALUATED" | "all";

export const POLL_START_MS = 1_000;
export const POLL_MAX_MS = 5_000;
export const RUNS_PAGE_SIZE = 20;
export const FINDINGS_PAGE_SIZE = 100;

export interface CheckRunState {
  /** A startCheck request is in flight. */
  starting: boolean;
  /** resume() is listing runs; start() is ignored until it knows whether one is in flight. */
  loadingRuns: boolean;
  runId: string | null;
  jobState: JobState | null;
  display: JobDisplay | null;
  /** Last getCheckRun reply for the selected run. */
  run: CheckRun | null;
  /** Newest-first runs seen by resume(). */
  runs: CheckRun[];
  findings: CheckFinding[];
  nextCursor: string | null;
  statusFilter: StatusFilter;
  loadingFindings: boolean;
  canCancel: boolean;
  /** Banner for PARTIAL / FAILED / CANCELLED; null otherwise. */
  banner: string | null;
  /** True only for a SUCCEEDED run with no NOT_EVALUATED rows and no failures. */
  zeroFailures: boolean;
  error: string | null;
}

const INITIAL: CheckRunState = {
  starting: false,
  loadingRuns: false,
  runId: null,
  jobState: null,
  display: null,
  run: null,
  runs: [],
  findings: [],
  nextCursor: null,
  statusFilter: "all",
  loadingFindings: false,
  canCancel: false,
  banner: null,
  zeroFailures: false,
  error: null,
};

export interface CheckRunDeps {
  api: CheckRunApi;
  projectId: string;
  newIntentId?: () => string;
}

function isNonTerminal(state: JobState): boolean {
  return !jobDisplay({ state, progress: 0 }).terminal;
}

/** UI-free state for server check runs: start, poll, resume, select, page findings, cancel. */
export class CheckRunController {
  private state: CheckRunState = INITIAL;
  private readonly listeners = new Set<() => void>();
  /** Bumped by reset/start/select/resume: replies of an older generation are dropped. */
  private generation = 0;
  /** Bumped whenever the findings list restarts (filter, run change). */
  private findingsEpoch = 0;
  private tracker: JobTracker | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private polling = false;
  private delayMs = POLL_START_MS;
  private etag: string | null = null;
  private cancelInFlight = false;
  private cancelIntent: { key: string; id: string } | null = null;
  private readonly newIntentId: () => string;

  constructor(private readonly deps: CheckRunDeps) {
    this.newIntentId = deps.newIntentId ?? (() => globalThis.crypto.randomUUID());
  }

  getState = (): CheckRunState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Project or model change: drops the state, the poll and any in-flight reply. */
  reset(): void {
    this.begin();
    this.set(INITIAL);
  }

  dispose(): void {
    this.begin();
    this.listeners.clear();
  }

  /** Starts a model check. Ignored while a start or resume is in flight or the shown run is non-terminal. */
  async start(snapshot: CheckSnapshot, rulesetVersionId: string): Promise<void> {
    const s = this.state;
    if (s.starting || s.loadingRuns || (s.jobState !== null && isNonTerminal(s.jobState))) return;
    const generation = this.begin();
    this.set({ ...INITIAL, runs: s.runs, starting: true });
    try {
      const frame = await this.deps.api.shared.startCheck(
        {
          path: { projectId: this.deps.projectId },
          header: {},
          body: { kind: "MODEL", snapshotId: snapshot.id, scope: snapshot.scope, rulesetVersionId },
        },
        { intentId: this.newIntentId() },
      );
      if (generation !== this.generation) return;
      if ("error" in frame) return this.set({ ...INITIAL, runs: s.runs, error: checkRunErrorMessage(frame.error.code) });
      const tracker = createJobTracker(frame.result.jobId);
      if (!tracker.accept(tracker.beginPoll(), frame.result)) {
        return this.set({ ...INITIAL, runs: s.runs, error: checkRunErrorMessage("UNKNOWN") });
      }
      this.tracker = tracker;
      this.set({ ...INITIAL, runs: s.runs, runId: tracker.jobId });
      this.afterJob(generation, false);
    } catch {
      if (generation !== this.generation) return;
      this.set({ ...INITIAL, runs: s.runs, error: checkRunErrorMessage("OFFLINE") });
    }
  }

  /**
   * On page load: lists the project's runs and resumes the newest non-terminal one (never starts a
   * run). With a known snapshot its newest run is preferred; otherwise the newest run is shown read-only.
   */
  async resume(snapshotId?: string): Promise<void> {
    if (this.state.starting) return;
    const generation = this.begin();
    this.set({ ...INITIAL, runs: this.state.runs, loadingRuns: true });
    try {
      let items: CheckRun[] = [];
      if (snapshotId !== undefined) items = await this.listRuns(snapshotId);
      if (generation !== this.generation) return;
      if (items.length === 0) items = await this.listRuns(undefined);
      if (generation !== this.generation) return;
      const pick = items.find((r) => isNonTerminal(r.state)) ?? items[0];
      this.set({ ...INITIAL, runs: items });
      if (pick !== undefined) await this.open(generation, pick);
    } catch (e) {
      if (generation === this.generation) this.set({ ...INITIAL, runs: this.state.runs, error: errorText(e) });
    }
  }

  /** Shows an earlier run and its findings, polling it when it is still in flight. */
  async select(runId: string): Promise<void> {
    // Selecting during a start would drop its reply and let a second start through.
    if (this.state.starting || (runId === this.state.runId && this.state.run !== null)) return;
    const generation = this.begin();
    const known = this.state.runs.find((r) => r.id === runId);
    this.set({ ...INITIAL, runs: this.state.runs, runId });
    try {
      let run = known;
      if (run === undefined) {
        const frame = await this.deps.api.shared.getCheckRun({ path: { projectId: this.deps.projectId, runId } });
        if (generation !== this.generation) return;
        if ("error" in frame) return this.fail(generation, frame.error.code);
        run = frame.result;
      }
      await this.open(generation, run);
    } catch (e) {
      if (generation === this.generation) this.fail(generation, errorCode(e));
    }
  }

  /** Next findings page; no-op when there is none or a page is in flight. */
  async loadMore(): Promise<void> {
    const { nextCursor, loadingFindings, runId, run } = this.state;
    if (nextCursor === null || loadingFindings || runId === null || run === null) return;
    await this.loadFindings(this.generation, nextCursor);
  }

  /** Reloads the first findings page of the shown run (e.g. after an issue was linked). */
  async reloadFindings(): Promise<void> {
    if (this.state.run === null) return;
    // Keeps the shown rows until the fresh page replaces them, so an open panel is not unmounted.
    await this.loadFindings(this.generation, undefined);
  }

  /** Changes the status filter and reloads the first page. */
  setStatusFilter(filter: StatusFilter): void {
    if (filter === this.state.statusFilter) return;
    this.findingsEpoch++;
    this.set(this.derive({ ...this.state, statusFilter: filter, findings: [], nextCursor: null, loadingFindings: false }));
    if (this.state.run !== null) void this.loadFindings(this.generation, undefined);
  }

  /** Asks the server to cancel the polled run, with If-Match from the last getJob. */
  async cancel(reason: string = checkRunMessages.defaultCancelReason): Promise<void> {
    const generation = this.generation;
    const { runId, jobState } = this.state;
    const etag = this.etag;
    if (runId === null || etag === null || this.cancelInFlight || jobState === null || jobState === "CANCEL_REQUESTED") return;
    const built = buildCancelJobPayload({ projectId: this.deps.projectId, jobId: runId, reason, ifMatch: etag });
    if (!built.ok) return this.set({ ...this.state, error: checkRunErrorMessage("VALIDATION_FAILED") });
    const key = JSON.stringify({ body: built.payload.body, etag });
    if (this.cancelIntent === null || this.cancelIntent.key !== key) this.cancelIntent = { key, id: this.newIntentId() };
    this.cancelInFlight = true;
    this.set(this.derive(this.state));
    let error: string | null = null;
    try {
      const frame = await this.deps.api.shared.cancelJob(built.payload, { intentId: this.cancelIntent.id });
      if (generation !== this.generation) return;
      this.cancelInFlight = false;
      if ("error" in frame) {
        if (frame.statusCode === 403) error = checkRunErrorMessage("CANCEL_FORBIDDEN");
        else error = checkRunErrorMessage(frame.error.code === "NOT_FOUND" ? "NOT_FOUND" : "CANCEL_FAILED");
        // Stale or terminal: fetch a fresh job and etag now.
        if (frame.statusCode === 409 || frame.statusCode === 428) {
          error = null;
          this.cancelIntent = null;
          this.pollNow(generation);
        }
      } else {
        this.cancelIntent = null;
        if (typeof frame.etag === "string") this.etag = frame.etag;
        const tracker = this.tracker;
        if (tracker !== null && tracker.accept(tracker.beginPoll(), frame.result)) this.syncJob(generation);
      }
    } catch {
      if (generation !== this.generation) return;
      this.cancelInFlight = false;
      error = checkRunErrorMessage("OFFLINE");
    }
    this.set(this.derive({ ...this.state, error }));
  }

  // --- internals ---

  private begin(): number {
    this.clearPollTimer();
    this.tracker = null;
    this.polling = false;
    this.etag = null;
    this.cancelInFlight = false;
    this.cancelIntent = null;
    this.findingsEpoch++;
    return ++this.generation;
  }

  private async listRuns(snapshotId: string | undefined): Promise<CheckRun[]> {
    const frame = await this.deps.api.shared.listCheckRuns({
      path: { projectId: this.deps.projectId },
      query: { limit: RUNS_PAGE_SIZE, ...(snapshotId !== undefined ? { snapshotId } : {}) },
    });
    if ("error" in frame) throw Object.assign(new Error(frame.error.code), { code: frame.error.code });
    return frame.result.items;
  }

  /** Shows a run: non-terminal runs are polled, terminal ones load their findings. */
  private async open(generation: number, run: CheckRun): Promise<void> {
    if (generation !== this.generation) return;
    this.set(this.derive({ ...INITIAL, runs: this.state.runs, statusFilter: this.state.statusFilter, runId: run.id, run, jobState: run.state, display: jobDisplay({ state: run.state, progress: 0 }) }));
    if (isNonTerminal(run.state)) {
      this.tracker = createJobTracker(run.id);
      this.afterJob(generation, true);
      return;
    }
    await this.loadFindings(generation, undefined);
  }

  /** Publishes a known job, finishes a terminal one, else schedules the first poll (at once when `immediate`). */
  private afterJob(generation: number, immediate: boolean): void {
    const tracker = this.tracker;
    if (tracker === null) return;
    if (tracker.current() !== undefined) {
      this.syncJob(generation);
      if (!tracker.shouldPoll()) return void this.finish(generation);
    }
    this.delayMs = POLL_START_MS;
    const first = immediate ? 0 : this.delayMs;
    if (!immediate) this.delayMs = Math.min(this.delayMs * 2, POLL_MAX_MS);
    this.clearPollTimer();
    this.pollTimer = setTimeout(() => void this.poll(generation), first);
  }

  private pollNow(generation: number): void {
    this.clearPollTimer();
    void this.poll(generation);
  }

  private async poll(generation: number): Promise<void> {
    const tracker = this.tracker;
    if (generation !== this.generation || tracker === null || this.polling) return;
    this.polling = true;
    const token = tracker.beginPoll();
    const built = buildGetJobPayload({ projectId: this.deps.projectId, jobId: tracker.jobId });
    let fatal: string | null = built.ok ? null : checkRunErrorMessage("VALIDATION_FAILED");
    try {
      if (built.ok) {
        const frame = await this.deps.api.shared.getJob(built.payload);
        if (generation !== this.generation) return;
        if ("error" in frame) {
          // 5xx and throttling are retried; any other verdict ends the wait.
          if (frame.statusCode < 500 && frame.statusCode !== 429) fatal = checkRunErrorMessage(frame.error.code);
        } else if (tracker.accept(token, frame.result)) {
          if (typeof frame.etag === "string") this.etag = frame.etag;
        }
      }
    } catch {
      // Transient transport error: keep polling.
    }
    if (generation !== this.generation) return;
    this.polling = false;
    if (fatal !== null) {
      // Polling has stopped, so the etag can no longer be refreshed: no cancel without one.
      this.etag = null;
      return this.set(this.derive({ ...this.state, error: fatal }));
    }
    this.syncJob(generation);
    if (!tracker.shouldPoll()) return void this.finish(generation);
    this.pollTimer = setTimeout(() => void this.poll(generation), this.delayMs);
    this.delayMs = Math.min(this.delayMs * 2, POLL_MAX_MS);
  }

  /** Publishes the tracker's current job into the state. */
  private syncJob(generation: number): void {
    if (generation !== this.generation) return;
    const job = this.tracker?.current();
    if (job === undefined) return;
    this.set(this.derive({ ...this.state, runId: job.jobId, jobState: job.state, display: jobDisplay(job), error: null }));
  }

  /** Terminal job: load the run and its first findings page. */
  private async finish(generation: number): Promise<void> {
    const runId = this.state.runId;
    if (runId === null) return;
    this.clearPollTimer();
    try {
      const frame = await this.deps.api.shared.getCheckRun({ path: { projectId: this.deps.projectId, runId } });
      if (generation !== this.generation) return;
      if ("error" in frame) return this.fail(generation, frame.error.code);
      this.set(this.derive({ ...this.state, run: frame.result }));
    } catch (e) {
      if (generation === this.generation) this.fail(generation, errorCode(e));
      return;
    }
    await this.loadFindings(generation, undefined);
  }

  private async loadFindings(generation: number, cursor: string | undefined): Promise<void> {
    const runId = this.state.runId;
    if (runId === null) return;
    const epoch = ++this.findingsEpoch;
    const filter = this.state.statusFilter;
    this.set(this.derive({ ...this.state, loadingFindings: true }));
    const stale = (): boolean => generation !== this.generation || epoch !== this.findingsEpoch;
    try {
      const frame = await this.deps.api.shared.listFindings({
        path: { projectId: this.deps.projectId, runId },
        query: {
          limit: FINDINGS_PAGE_SIZE,
          ...(cursor !== undefined ? { cursor } : {}),
          ...(filter !== "all" ? { status: filter } : {}),
        },
      });
      if (stale()) return;
      if ("error" in frame) {
        return this.set(this.derive({ ...this.state, loadingFindings: false, error: checkRunErrorMessage(frame.error.code) }));
      }
      const { items, nextCursor } = frame.result;
      this.set(
        this.derive({
          ...this.state,
          loadingFindings: false,
          findings: cursor === undefined ? items : [...this.state.findings, ...items],
          nextCursor,
        }),
      );
    } catch {
      if (!stale()) this.set(this.derive({ ...this.state, loadingFindings: false, error: checkRunErrorMessage("OFFLINE") }));
    }
  }

  private fail(generation: number, code: string): void {
    if (generation !== this.generation) return;
    this.set(this.derive({ ...this.state, error: checkRunErrorMessage(code), loadingFindings: false }));
  }

  /** Recomputes the fields that depend on others. */
  private derive(s: CheckRunState): CheckRunState {
    const { jobState, run } = s;
    const noFailures =
      jobState === "SUCCEEDED" &&
      run !== null &&
      run.state === "SUCCEEDED" &&
      run.ruleSummaries !== null &&
      run.coverage !== null &&
      run.coverage.rules.notEvaluatedRows === 0 &&
      run.ruleSummaries.every((r) => r.notEvaluated === 0 && r.fail === 0) &&
      !s.findings.some((f) => f.status === "NOT_EVALUATED" || f.status === "FAIL");
    return {
      ...s,
      canCancel: jobState !== null && jobDisplay({ state: jobState, progress: 0 }).cancellable && this.etag !== null && !this.cancelInFlight,
      banner: jobState === null ? null : checkRunBanner(jobState),
      zeroFailures: noFailures,
    };
  }

  private clearPollTimer(): void {
    if (this.pollTimer !== null) clearTimeout(this.pollTimer);
    this.pollTimer = null;
  }

  private set(next: CheckRunState): void {
    this.state = next;
    for (const l of [...this.listeners]) l();
  }
}

function errorCode(e: unknown): string {
  const code = typeof e === "object" && e !== null ? (e as { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : "OFFLINE";
}

function errorText(e: unknown): string {
  return checkRunErrorMessage(errorCode(e));
}
