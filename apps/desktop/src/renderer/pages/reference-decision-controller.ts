import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { ReferenceItem } from "./project-references-controller.js";
import type { ReferenceListSink } from "./reference-create-controller.js";
import { projectReferencesMessages as msg } from "./project-references-messages.js";

export type ReferenceDecisionApi = { shared: Pick<BridgeApi["shared"], "approveReference"> };
export type ReferenceDecision = "APPROVE" | "REJECT";
export type ReferenceDecisionRow = Pick<ReferenceItem, "id" | "code" | "etag" | "sourceRevisionId" | "ownerId">;

export const NOTE_LIMIT = 2000;

export interface ReferenceDecisionState {
  note: string;
  noteError: string | null;
  saving: boolean;
  canSubmit: boolean;
  message: string | null;
  retryable: boolean;
  /** The decision was recorded; the list is reloading or reloaded. */
  done: boolean;
}

const STALE_CODES: ReadonlySet<string> = new Set(["PRECONDITION_FAILED_STALE", "REFERENCE_STATE_INVALID", "REFERENCE_REVISION_MISMATCH"]);

/**
 * One decision (approve or reject) on one `IN_REVIEW` row. Create a new controller per row action;
 * `dispose()` makes every late response a no-op.
 */
export class ReferenceDecisionController {
  private readonly listeners = new Set<() => void>();
  private readonly newIntentId: () => string;
  private note = "";
  private noteError: string | null = null;
  private saving = false;
  private message: string | null = null;
  private retryable = false;
  private done = false;
  private intent: { id: string; key: string } | null = null;
  private disposed = false;
  private state: ReferenceDecisionState;

  constructor(
    private readonly api: ReferenceDecisionApi,
    private readonly projectId: string,
    private readonly row: ReferenceDecisionRow,
    readonly decision: ReferenceDecision,
    private readonly references: ReferenceListSink,
    options: { newIntentId?: () => string } = {},
  ) {
    this.newIntentId = options.newIntentId ?? (() => globalThis.crypto.randomUUID());
    this.state = this.snapshot();
  }

  getState = (): ReferenceDecisionState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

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
    const body = { decision: this.decision, revisionId: this.row.sourceRevisionId, note: this.note.trim() };
    const etag = this.row.etag;
    // Same body and If-Match => same intent; a changed note or etag renews it.
    const key = JSON.stringify({ body, etag });
    if (this.intent === null || this.intent.key !== key) this.intent = { id: this.newIntentId(), key };
    const intentId = this.intent.id;
    this.saving = true;
    this.message = null;
    this.noteError = null;
    this.retryable = false;
    this.publish();
    let message: string | null = null;
    let retryable = false;
    let reload = false;
    let created = false;
    try {
      const frame = await this.api.shared.approveReference(
        { path: { projectId: this.projectId, referenceId: this.row.id }, header: { "If-Match": etag }, body },
        { intentId },
      );
      if ("error" in frame) {
        const { statusCode, error } = frame;
        const details = typeof error.details === "object" && error.details !== null ? (error.details as { reason?: unknown }) : {};
        if (statusCode === 403) message = details.reason === "DUAL_CONTROL" ? msg.decisionDualControl : msg.decisionForbidden;
        else if (statusCode === 428 || (statusCode === 409 && STALE_CODES.has(error.code))) {
          message = msg.decisionStale;
          reload = true;
        } else if (statusCode === 409 && error.code === "SOURCE_NOT_READY") message = msg.sourceNotReady;
        else if (statusCode === 409 && error.code === "PROJECT_ARCHIVED") message = msg.projectArchived;
        else if (statusCode >= 500 || error.code === "OFFLINE" || error.code === "DEADLINE_EXCEEDED" || error.retryable) {
          message = msg.decisionRetryable;
          retryable = true;
        } else message = msg.decisionFailed;
        // A 4xx verdict ends the intent; 5xx and transport failures retry under it.
        if (!retryable) this.intent = null;
      } else {
        created = true;
        this.intent = null;
      }
    } catch {
      message = msg.decisionRetryable;
      retryable = true;
    }
    if (this.disposed) return;
    this.saving = false;
    this.message = created ? msg.decisionDone(this.decision, this.row.code) : message;
    this.retryable = retryable;
    this.done = created;
    this.publish();
    if (this.message !== null && (created || reload)) await this.references.reload(this.message);
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
  }

  private computeCanSubmit(): boolean {
    const length = this.note.trim().length;
    return !this.saving && !this.done && length >= 1 && length <= NOTE_LIMIT;
  }

  private snapshot(): ReferenceDecisionState {
    const tooLong = this.note.trim().length > NOTE_LIMIT;
    return {
      note: this.note,
      noteError: this.noteError ?? (tooLong ? msg.decisionNoteInvalid : null),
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
