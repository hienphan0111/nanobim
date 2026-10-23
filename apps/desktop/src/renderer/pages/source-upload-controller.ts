import type { BridgeApi } from "@mach-bim/desktop-preload";
import { createJobTracker, isTerminalState, type JobTracker } from "@mach-bim/job-core";

export type SourceUploadApi = {
  assets: Pick<BridgeApi["assets"], "pick" | "upload">;
  shared: Pick<BridgeApi["shared"], "finalizeUpload" | "getJob">;
};

export type SourceUploadStep =
  | "idle"
  | "picking"
  | "uploading"
  | "finalizing"
  | "scanning"
  | "ready"
  | "failed"
  | "cancelled";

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
}

export interface SourceUploadState {
  step: SourceUploadStep;
  error?: SourceUploadError;
  asset?: UploadedAsset;
}

export const POLL_START_MS = 1_000;
export const POLL_MAX_MS = 5_000;
export const SCAN_TIMEOUT_MS = 5 * 60_000;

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
    this.set({ step: "scanning", asset });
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
      }
    } catch {
      // A thrown transport error is transient: keep polling until the cap.
    }
    if (!this.current(run)) return;
    this.polling = false;
    if (failure !== null) return this.fail(failure);
    if (terminal) {
      this.begin();
      const asset = this.state.asset;
      this.set({ step: "ready", ...(asset ? { asset } : {}) });
      return;
    }
    if (this.repoll) {
      this.clearPollTimer();
      void this.poll(run);
      return;
    }
    this.schedule(run);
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
