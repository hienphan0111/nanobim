import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { BasisVersionItem } from "./basis-versions-controller.js";
import { projectSettingsMessages as msg } from "./project-settings-messages.js";

export type BasisDecisionApi = { shared: Pick<BridgeApi["shared"], "approveBasis"> };
/**
 * Reloads the #360 list. The reload drops the row and this form with it, so the list announces `notice`.
 */
export interface BasisReloadSink {
  reload(notice: string): Promise<void>;
}
export type BasisDecision = "APPROVE" | "REJECT";

export const NOTE_LIMIT = 2000;

export interface BasisDecisionState {
  note: string;
  noteError: string | null;
  saving: boolean;
  canSubmit: boolean;
  message: string | null;
  retryable: boolean;
  /** The decision was recorded; the list is reloading or reloaded. */
  done: boolean;
}

const STALE_CODES: ReadonlySet<string> = new Set(["PRECONDITION_FAILED_STALE", "BASIS_STATE_INVALID", "BASIS_REVISION_MISMATCH"]);

/**
 * One decision (approve or reject) on one `IN_REVIEW` row. Create a new controller per row action;
 * `dispose()` makes every late response a no-op.
 */
export class BasisDecisionController {
  private readonly listeners = new Set<() => void>();
  private readonly newIntentId: () => string;
  private readonly canSubmitNow: () => boolean;
  private note = "";
  private noteError: string | null = null;
  private saving = false;
  private message: string | null = null;
  private retryable = false;
  private done = false;
  private intent: { id: string; key: string } | null = null;
  private disposed = false;
  private state: BasisDecisionState;

  constructor(
    private readonly api: BasisDecisionApi,
    private readonly projectId: string,
    private readonly row: BasisVersionItem,
    readonly decision: BasisDecision,
    private readonly basis: BasisReloadSink,
    options: { newIntentId?: () => string; canSubmit?: () => boolean } = {},
  ) {
    this.newIntentId = options.newIntentId ?? (() => globalThis.crypto.randomUUID());
    this.canSubmitNow = options.canSubmit ?? (() => true);
    this.state = this.snapshot();
  }

  getState = (): BasisDecisionState => {
    // The page's offline gate can change without an edit.
    if (!this.disposed) {
      const canSubmit = this.computeCanSubmit();
      if (canSubmit !== this.state.canSubmit) this.state = { ...this.state, canSubmit };
    }
    return this.state;
  };

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  refreshAvailability(): void {
    if (!this.disposed) this.publish();
  }

  setNote(value: string): void {
    if (this.disposed || this.saving || this.done) return;
    this.note = value;
    this.noteError = null;
    this.message = null;
    this.retryable = false;
    this.publish();
  }

  async submit(): Promise<void> {
    if (this.disposed || this.saving || this.done || !this.computeCanSubmit()) return;
    const note = this.note.trim();
    const body = { decision: this.decision, revisionId: this.row.id, note };
    // Same body => same intent; a changed decision or note renews it.
    const key = JSON.stringify(body);
    if (this.intent === null || this.intent.key !== key) this.intent = { id: this.newIntentId(), key };
    const intentId = this.intent.id;
    this.saving = true;
    this.message = null;
    this.noteError = null;
    this.retryable = false;
    this.publish();
    let message: string | null = null;
    let noteError: string | null = null;
    let retryable = false;
    let reload = false;
    let created = false;
    try {
      const frame = await this.api.shared.approveBasis(
        { path: { projectId: this.projectId, versionId: this.row.id }, header: { "If-Match": this.row.etag }, body },
        { intentId },
      );
      if ("error" in frame) {
        const { statusCode, error } = frame;
        const details = typeof error.details === "object" && error.details !== null ? (error.details as { reason?: unknown }) : {};
        if (statusCode === 403) message = details.reason === "DUAL_CONTROL" ? msg.basisDecisionDualControl : msg.basisDecisionForbidden;
        else if (statusCode === 428 || (statusCode === 409 && STALE_CODES.has(error.code))) {
          message = msg.basisDecisionStale;
          reload = true;
        } else if (statusCode === 409 && error.code === "BASIS_SOURCE_NOT_ACTIVE") message = msg.basisSourceNotActive;
        else if (statusCode === 409 && error.code === "PROJECT_ARCHIVED") message = msg.archived;
        else if (statusCode === 422) noteError = msg.basisDecisionNoteInvalid;
        else if (statusCode >= 500 || error.code === "OFFLINE" || error.code === "DEADLINE_EXCEEDED" || error.retryable) {
          message = msg.basisDecisionRetryable;
          retryable = true;
        } else message = msg.basisDecisionFailed;
        // A 4xx verdict ends the intent; 5xx and transport failures retry under it.
        if (!retryable) this.intent = null;
      } else {
        created = true;
        this.intent = null;
      }
    } catch {
      message = msg.basisDecisionRetryable;
      retryable = true;
    }
    if (this.disposed) return;
    this.saving = false;
    this.message = created ? (this.decision === "APPROVE" ? msg.basisApproved : msg.basisRejected) : message;
    this.noteError = noteError;
    this.retryable = retryable;
    this.done = created;
    this.publish();
    if (this.message !== null && (created || reload)) await this.basis.reload(this.message);
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
  }

  private computeCanSubmit(): boolean {
    const length = this.note.trim().length;
    return !this.saving && !this.done && length >= 1 && length <= NOTE_LIMIT && this.canSubmitNow();
  }

  private snapshot(): BasisDecisionState {
    const tooLong = this.note.trim().length > NOTE_LIMIT;
    return {
      note: this.note,
      noteError: this.noteError ?? (tooLong ? msg.basisDecisionNoteInvalid : null),
      saving: this.saving,
      canSubmit: this.computeCanSubmit(),
      message: this.message,
      retryable: this.retryable,
      done: this.done,
    };
  }

  private publish(): void {
    this.state = this.snapshot();
    for (const l of [...this.listeners]) l();
  }
}
