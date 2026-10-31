import type { BridgeApi } from "@mach-bim/desktop-preload";
import {
  buildCancelJobPayload,
  createJobTracker,
  isTerminalState,
  type JobTracker,
  type PayloadFieldError,
} from "@mach-bim/job-core";

export type SourceUploadApi = {
  assets: Pick<BridgeApi["assets"], "pick" | "upload">;
  shared: Pick<BridgeApi["shared"], "finalizeUpload" | "getJob" | "cancelJob">;
};

export type SourceUploadStep =
  | "idle"
  | "picking"
  | "uploading"
  | "finalizing"
  | "scanning"
  | "ready"
  | "failed"
  | "cancelled"
  /** The backend cancelled the scan job (not the local `cancelled`). */
  | "cancelled-remote";

/** The finalized asset; deliberately has no upload URL or file path. */
export interface UploadedAsset {
  uploadId: string;
  sha256: string;
  assetId: string;
  sourceRevisionId: string;
  jobId: string;
  state: "QUARANTINED" | "PROCESSING" | "READY" | "REJECTED";
}

export interface SourceUploadError {
  code: string;
  message: string;
  /** `details.backendCode` of UPLOAD_REJECTED, when main supplied one. */
  backendCode?: string;
  /** Cancel errors only: the same press may be repeated. */
  retryable?: boolean;
}

export interface SourceUploadState {
  step: SourceUploadStep;
  error?: SourceUploadError;
  asset?: UploadedAsset;
  /** In `scanning`: a cancel can be sent now (etag known, none in flight, not yet requested). */
  canCancelRemote?: boolean;
  /** The job finished before the cancel landed. */
  notice?: "CANCEL_TOO_LATE";
}

export type CancelProcessingResult = { ok: true } | { ok: false; errors: PayloadFieldError[] };

export const POLL_START_MS = 1_000;
export const POLL_MAX_MS = 5_000;
export const SCAN_TIMEOUT_MS = 5 * 60_000;
export const MAX_REASON_LENGTH = 2000;

export interface SourceUploadOptions {
  newIntentId?: () => string;
}

const ACTIVE: ReadonlySet<SourceUploadStep> = new Set(["picking", "uploading", "finalizing", "scanning"]);

export function isUploadActive(step: SourceUploadStep): boolean {
  return ACTIVE.has(step);
}

/**
 * UI-free pick → upload → finalize → scan state machine. One run at a time; `cancel()` and
 * `dispose()` invalidate the run so late replies are dropped (a main-side upload that already
 * returned cannot be aborted).
 */
export class SourceUploadController {
  private state: SourceUploadState = { step: "idle" };
  private readonly listeners = new Set<() => void>();
  private run = 0;
  private handleId: string | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  private tracker: JobTracker | null = null;
  private polling = false;
  private repoll = false;
  private delayMs = POLL_START_MS;
  private etag: string | null = null;
  private cancelInFlight = false;
  private jobCancelRequested = false;
  private intent: { id: string; key: string } | null = null;
  private readonly newIntentId: () => string;

  constructor(
    private readonly api: SourceUploadApi,
    private readonly projectId: string,
    options: SourceUploadOptions = {},
  ) {
    this.newIntentId = options.newIntentId ?? (() => globalThis.crypto.randomUUID());
  }

  getState = (): SourceUploadState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Starts a fresh run at the file picker. Ignored while a run is active. */
  start(): void {
    if (isUploadActive(this.state.step)) return;
    const run = this.begin();
    this.handleId = null;
    this.set({ step: "picking" });
    void this.pick(run);
  }

  /** After UPLOAD_TRANSPORT_FAILED: uploads the same handle again (new intent on the next finalize). */
  retryUpload(): void {
    if (isUploadActive(this.state.step) || this.handleId === null || this.state.error?.code !== "UPLOAD_TRANSPORT_FAILED") return;
    const run = this.begin();
    this.set({ step: "uploading" });
    void this.upload(run, this.handleId);
  }

  /** Called with the `sourceRevisionId` of a `source.ready` event; a match re-polls at once. */
  notifySourceReady(sourceRevisionId: string): void {
    const { step, asset } = this.state;
    if (step !== "scanning" || asset?.sourceRevisionId !== sourceRevisionId) return;
    if (this.polling) {
      this.repoll = true;
      return;
    }
    this.clearPollTimer();
    void this.poll(this.run);
  }

  /**
   * Asks the backend to cancel the scan job. Ignored outside `scanning`, before an etag is known, or
   * while another cancel is in flight. The run keeps polling; the job's terminal state ends it.
   */
  async cancelProcessing(reason: string): Promise<CancelProcessingResult> {
    const run = this.run;
    const asset = this.state.asset;
    const etag = this.etag;
    if (this.state.step !== "scanning" || asset === undefined || etag === null || this.cancelInFlight) return { ok: true };
    // The job-cancel schema only sets minLength; the 2000-char cap is enforced here.
    if (reason.length > MAX_REASON_LENGTH) return { ok: false, errors: [{ path: "/body/reason", code: "maxLength" }] };
    const built = buildCancelJobPayload({ projectId: this.projectId, jobId: asset.jobId, reason, ifMatch: etag });
    if (!built.ok) return built;
    // Same body and ETag => same intent, so a retry after a lost reply is deduped by the server.
    const key = JSON.stringify({ body: built.payload.body, etag });
    if (this.intent === null || this.intent.key !== key) this.intent = { id: this.newIntentId(), key };
    const intentId = this.intent.id;
    this.cancelInFlight = true;
    this.publishScan(undefined);
    let error: SourceUploadError | undefined;
    try {
      const frame = await this.api.shared.cancelJob(built.payload, { intentId });
      if (!this.current(run)) return { ok: true };
      this.cancelInFlight = false;
      if ("error" in frame) {
        const { statusCode } = frame;
        const code = frame.error.code;
        if (statusCode === 409 && code === "JOB_ALREADY_TERMINAL") {
          this.intent = null;
          if (this.applyCancelReplyJob(frame.error.details?.job)) return { ok: true };
          this.refreshEtag(run);
        } else if ((statusCode === 409 && code === "PRECONDITION_FAILED_STALE") || statusCode === 428) {
          this.intent = null;
          this.refreshEtag(run);
        } else if (statusCode === 404) {
          this.intent = null;
          this.fail({ code: "JOB_NOT_FOUND" });
          return { ok: true };
        } else if (statusCode === 403) {
          this.intent = null;
          error = { code: "CANCEL_FORBIDDEN", message: "CANCEL_FORBIDDEN" };
        } else if (statusCode >= 500 || statusCode === 429 || code === "OFFLINE" || code === "DEADLINE_EXCEEDED" || frame.error.retryable) {
          error = retryableCancelError();
        } else {
          this.intent = null;
          error = { code: "CANCEL_FAILED", message: "CANCEL_FAILED" };
        }
      } else {
        this.intent = null;
        if (typeof frame.etag === "string") this.etag = frame.etag;
        if (this.applyCancelReplyJob(frame.result)) return { ok: true };
      }
    } catch {
      if (!this.current(run)) return { ok: true };
      this.cancelInFlight = false;
      error = retryableCancelError();
    }
    this.publishScan(error);
    return { ok: true };
  }

  cancel(): void {
    if (!isUploadActive(this.state.step)) return;
    this.begin();
    this.handleId = null;
    this.set({ step: "cancelled" });
  }

  dispose(): void {
    this.begin();
    this.listeners.clear();
  }

  /** Invalidates the previous run and returns the id of the new one. */
  private begin(): number {
    this.clearTimers();
    this.tracker = null;
    this.polling = false;
    this.repoll = false;
    this.etag = null;
    this.cancelInFlight = false;
    this.jobCancelRequested = false;
    this.intent = null;
    return ++this.run;
  }

  private current(run: number): boolean {
    return run === this.run;
  }

  private async pick(run: number): Promise<void> {
    try {
      const frame = await this.api.assets.pick({ projectId: this.projectId, purpose: "DOCUMENT" });
      if (!this.current(run)) return;
      if ("error" in frame) return this.fail(frame.error);
      const { cancelled, file } = frame.result;
      if (cancelled || file === null) return this.set({ step: "idle" });
      this.handleId = file.handleId;
      this.set({ step: "uploading" });
      await this.upload(run, file.handleId);
    } catch (e) {
      if (this.current(run)) this.fail(e);
    }
  }

  private async upload(run: number, handleId: string): Promise<void> {
    try {
      const frame = await this.api.assets.upload({ projectId: this.projectId, handleId, purpose: "DESIGN_DOCUMENT" });
      if (!this.current(run)) return;
      if ("error" in frame) return this.fail(frame.error);
      const { uploadId, sha256, sizeBytes } = frame.result;
      this.set({ step: "finalizing" });
      await this.finalize(run, uploadId, sha256, sizeBytes);
    } catch (e) {
      if (this.current(run)) this.fail(e);
    }
  }

  private async finalize(run: number, uploadId: string, sha256: string, sizeBytes: number): Promise<void> {
    try {
      const frame = await this.api.shared.finalizeUpload(
        { path: { projectId: this.projectId, uploadId }, body: { sha256, sizeBytes } },
        { intentId: this.newIntentId() },
      );
      if (!this.current(run)) return;
      if ("error" in frame) return this.fail(frame.error);
      const { assetId, sourceRevisionId, jobId, state } = frame.result;
      const asset: UploadedAsset = { uploadId, sha256, assetId, sourceRevisionId, jobId, state };
      if (state === "READY") return this.set({ step: "ready", asset });
      this.startScan(run, asset);
    } catch (e) {
      if (this.current(run)) this.fail(e);
    }
  }

  private startScan(run: number, asset: UploadedAsset): void {
    this.tracker = createJobTracker(asset.jobId);
    this.delayMs = POLL_START_MS;
    this.set({ step: "scanning", asset, canCancelRemote: false });
    this.deadlineTimer = setTimeout(() => {
      if (!this.current(run)) return;
      this.begin();
      this.set({ step: "failed", asset, error: { code: "SCAN_TIMEOUT", message: "The scan did not finish in time" } });
    }, SCAN_TIMEOUT_MS);
    this.schedule(run);
  }

  private schedule(run: number): void {
    this.clearPollTimer();
    this.pollTimer = setTimeout(() => void this.poll(run), this.delayMs);
    this.delayMs = Math.min(this.delayMs * 2, POLL_MAX_MS);
  }

  private async poll(run: number): Promise<void> {
    const tracker = this.tracker;
    if (!this.current(run) || tracker === null || this.polling) return;
    this.polling = true;
    this.repoll = false;
    const token = tracker.beginPoll();
    let terminal = false;
    let finalState: string | undefined;
    let failure: SourceUploadError | null = null;
    try {
      const frame = await this.api.shared.getJob({ path: { projectId: this.projectId, jobId: tracker.jobId } });
      if (!this.current(run)) return;
      if ("error" in frame) {
        // 5xx and throttling are retried until the cap; any other verdict ends the wait.
        if (frame.statusCode < 500 && frame.statusCode !== 429) failure = errorOf(frame.error);
      } else if (tracker.accept(token, frame.result)) {
        const job = tracker.current();
        terminal = job !== undefined && isTerminalState(job.state);
        finalState = job?.state;
        if (typeof frame.etag === "string") this.etag = frame.etag;
        this.jobCancelRequested = job?.state === "CANCEL_REQUESTED";
      }
    } catch {
      // A thrown transport error is transient: keep polling until the cap.
    }
    if (!this.current(run)) return;
    this.polling = false;
    if (failure !== null) return this.fail(failure);
    if (terminal) return this.finishWith(finalState ?? "SUCCEEDED", false);
    this.publishScan(this.state.error);
    if (this.repoll) {
      this.clearPollTimer();
      void this.poll(run);
      return;
    }
    this.schedule(run);
  }

  /**
   * Ends the run on a terminal job state: CANCELLED -> `cancelled-remote`; FAILED/PARTIAL (polled or
   * from a cancel reply) -> `failed` with JOB_FAILED / JOB_PARTIAL; SUCCEEDED -> `ready`.
   */
  private finishWith(jobState: string, cancelReply: boolean): void {
    const asset = this.state.asset;
    const keep = asset ? { asset } : {};
    this.begin();
    if (jobState === "CANCELLED") this.set({ step: "cancelled-remote", ...keep });
    else if ((jobState === "FAILED" || jobState === "PARTIAL")) {
      this.set({ step: "failed", error: { code: `JOB_${jobState}`, message: `JOB_${jobState}` }, ...keep });
    } else this.set({ step: "ready", ...keep, ...(cancelReply && jobState === "SUCCEEDED" ? { notice: "CANCEL_TOO_LATE" as const } : {}) });
  }

  /**
   * Feeds the job carried by a cancel reply through the tracker (schema and jobId checked).
   * Returns true when it was terminal and the run has ended.
   */
  private applyCancelReplyJob(reply: unknown): boolean {
    const tracker = this.tracker;
    if (tracker === null || !tracker.accept(tracker.beginPoll(), reply)) return false;
    const job = tracker.current();
    if (job !== undefined && isTerminalState(job.state)) {
      this.finishWith(job.state, true);
      return true;
    }
    this.jobCancelRequested = job?.state === "CANCEL_REQUESTED";
    return false;
  }

  /** One extra getJob for a fresh etag; polling then carries on at its normal pace. */
  private refreshEtag(run: number): void {
    if (this.polling) {
      this.repoll = true;
      return;
    }
    this.clearPollTimer();
    void this.poll(run);
  }

  private publishScan(error: SourceUploadError | undefined): void {
    const asset = this.state.asset;
    if (this.state.step !== "scanning" || asset === undefined) return;
    this.set({
      step: "scanning",
      asset,
      canCancelRemote: this.etag !== null && !this.cancelInFlight && !this.jobCancelRequested,
      ...(error ? { error } : {}),
    });
  }

  private fail(source: unknown): void {
    this.begin();
    const asset = this.state.asset;
    this.set({ step: "failed", error: errorOf(source), ...(asset ? { asset } : {}) });
  }

  private clearPollTimer(): void {
    if (this.pollTimer !== null) clearTimeout(this.pollTimer);
    this.pollTimer = null;
  }

  private clearTimers(): void {
    this.clearPollTimer();
    if (this.deadlineTimer !== null) clearTimeout(this.deadlineTimer);
    this.deadlineTimer = null;
  }

  private set(next: SourceUploadState): void {
    this.state = next;
    for (const l of [...this.listeners]) l();
  }
}

function retryableCancelError(): SourceUploadError {
  return { code: "CANCEL_RETRYABLE", message: "CANCEL_RETRYABLE", retryable: true };
}

function errorOf(source: unknown): SourceUploadError {
  const e = (typeof source === "object" && source !== null ? source : {}) as {
    code?: unknown;
    message?: unknown;
    details?: unknown;
  };
  const code = typeof e.code === "string" ? e.code : "REQUEST_FAILED";
  const message = typeof e.message === "string" ? e.message : code;
  const details = typeof e.details === "object" && e.details !== null ? (e.details as { backendCode?: unknown }) : {};
  return {
    code,
    message,
    ...(typeof details.backendCode === "string" ? { backendCode: details.backendCode } : {}),
  };
}
