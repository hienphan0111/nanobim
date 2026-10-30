import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { ReferenceItem } from "./project-references-controller.js";
import type { ReferenceListSink } from "./reference-create-controller.js";
import { projectReferencesMessages as msg } from "./project-references-messages.js";

export type ReferenceArchiveApi = { shared: Pick<BridgeApi["shared"], "archiveReference"> };
export type ReferenceArchiveRow = Pick<ReferenceItem, "id" | "code" | "etag" | "state">;

export const REASON_LIMIT = 2000;

export interface ReferenceArchiveState {
  reason: string;
  reasonError: string | null;
  saving: boolean;
  canSubmit: boolean;
  message: string | null;
  retryable: boolean;
  /** The reference was archived; the list is reloading or reloaded. */
  done: boolean;
}

const STALE_CODES: ReadonlySet<string> = new Set(["PRECONDITION_FAILED_STALE", "REFERENCE_STATE_INVALID"]);

/**
 * One archive action on one row. Create a new controller per row action;
 * `dispose()` makes every late response a no-op.
 */
export class ReferenceArchiveController {
  private readonly listeners = new Set<() => void>();
  private readonly newIntentId: () => string;
  private reason = "";
  private reasonError: string | null = null;
  private saving = false;
  private message: string | null = null;
  private retryable = false;
  private done = false;
  private intent: { id: string; key: string } | null = null;
  private disposed = false;
  private state: ReferenceArchiveState;

  constructor(
    private readonly api: ReferenceArchiveApi,
    private readonly projectId: string,
    private readonly row: ReferenceArchiveRow,
    private readonly references: ReferenceListSink,
    options: { newIntentId?: () => string } = {},
  ) {
    this.newIntentId = options.newIntentId ?? (() => globalThis.crypto.randomUUID());
    this.state = this.snapshot();
  }

  getState = (): ReferenceArchiveState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  setReason(value: string): void {
    if (this.disposed || this.saving || this.done) return;
    this.reason = value;
    this.reasonError = null;
    this.message = null;
    this.retryable = false;
    this.publish();
  }

  async submit(): Promise<void> {
    if (this.disposed || this.saving || this.done || !this.computeCanSubmit()) return;
    const body = { reason: this.reason.trim() };
    const etag = this.row.etag;
    // Same body and If-Match => same intent; a changed reason or etag renews it.
    const key = JSON.stringify({ body, etag });
    if (this.intent === null || this.intent.key !== key) this.intent = { id: this.newIntentId(), key };
    const intentId = this.intent.id;
    this.saving = true;
    this.message = null;
    this.reasonError = null;
    this.retryable = false;
    this.publish();
    let message: string | null = null;
    let retryable = false;
    let reload = false;
    let archived = false;
    try {
      const frame = await this.api.shared.archiveReference(
        { path: { projectId: this.projectId, referenceId: this.row.id }, header: { "If-Match": etag }, body },
        { intentId },
      );
      if ("error" in frame) {
        const { statusCode, error } = frame;
        if (statusCode === 403) message = msg.archiveForbidden;
        else if (statusCode === 428 || (statusCode === 409 && STALE_CODES.has(error.code))) {
          message = msg.decisionStale;
          reload = true;
        } else if (statusCode === 409 && error.code === "PROJECT_ARCHIVED") message = msg.projectArchived;
        else if (statusCode >= 500 || error.code === "OFFLINE" || error.code === "DEADLINE_EXCEEDED" || error.retryable) {
          message = msg.archiveRetryable;
          retryable = true;
        } else message = msg.archiveFailed;
        // A 4xx verdict ends the intent; 5xx and transport failures retry under it.
        if (!retryable) this.intent = null;
      } else {
        archived = true;
        this.intent = null;
      }
    } catch {
      message = msg.archiveRetryable;
      retryable = true;
    }
    if (this.disposed) return;
    this.saving = false;
    this.message = archived ? msg.archiveDone(this.row.code) : message;
    this.retryable = retryable;
    this.done = archived;
    this.publish();
    if (this.message !== null && (archived || reload)) await this.references.reload(this.message);
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
  }

  private computeCanSubmit(): boolean {
    const length = this.reason.trim().length;
    return !this.saving && !this.done && length >= 1 && length <= REASON_LIMIT;
  }

  private snapshot(): ReferenceArchiveState {
    const tooLong = this.reason.trim().length > REASON_LIMIT;
    return {
      reason: this.reason,
      reasonError: this.reasonError ?? (tooLong ? msg.archiveReasonInvalid : null),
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
