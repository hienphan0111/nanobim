import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { validate } from "@mach-bim/contracts/browser";

export type IssueCommentDto = BridgeResult<"shared.addIssueComment">;
export type IssueCommentApi = { shared: Pick<BridgeApi["shared"], "addIssueComment"> };

/** The slice of the detail controller a comment needs. */
export interface CommentDetail {
  ifMatch(): { "If-Match": string } | undefined;
  reload(): Promise<void>;
}

export const MAX_SESSION_COMMENTS = 50;

export interface IssueCommentState {
  text: string;
  submitting: boolean;
  textInvalid: boolean;
  failure: { kind: "conflict" | "failed" | "requestFailed"; code: string | null } | null;
  /** Comments posted in this session, oldest first, capped. */
  comments: IssueCommentDto[];
}

/**
 * Posts one shared.addIssueComment per submission. One intentId per composed comment:
 * kept for a retry of unchanged text after a lost reply or 5xx, dropped on edit, success or
 * a 4xx verdict. A conflict is shown, never resent automatically.
 */
export class IssueCommentController {
  private state: IssueCommentState = { text: "", submitting: false, textInvalid: false, failure: null, comments: [] };
  private readonly listeners = new Set<() => void>();
  private intentId: string | null = null;
  private disposed = false;

  constructor(
    private readonly api: IssueCommentApi,
    private readonly detail: CommentDetail,
    private readonly projectId: string,
    private readonly issueId: string,
    private readonly newIntentId: () => string = () => globalThis.crypto.randomUUID(),
    /** Offline gate: false makes submit() a no-op that sends nothing. */
    private readonly canSubmit: () => boolean = () => true,
  ) {}

  getState = (): IssueCommentState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  edit(text: string): void {
    if (this.disposed || this.state.submitting) return;
    if (text !== this.state.text) this.intentId = null;
    this.set({ ...this.state, text, textInvalid: false });
  }

  async submit(): Promise<void> {
    if (this.disposed || this.state.submitting || !this.canSubmit()) return;
    const body = { text: this.state.text.trim(), attachmentRevisionIds: [] as string[] };
    if (!validate("issue-comment-create", body).ok) {
      this.set({ ...this.state, textInvalid: true, failure: null });
      return;
    }
    const header = this.detail.ifMatch();
    if (header === undefined) return;
    this.intentId ??= this.newIntentId();
    const intentId = this.intentId;
    this.set({ ...this.state, submitting: true, textInvalid: false, failure: null });
    let failure: IssueCommentState["failure"] = null;
    let comment: IssueCommentDto | null = null;
    // Only a lost reply or a 5xx may be retried under the same intent; any other verdict ends it.
    let intentEnded = true;
    try {
      const frame = await this.api.shared.addIssueComment(
        { path: { projectId: this.projectId, issueId: this.issueId }, header, body },
        { intentId },
      );
      if ("error" in frame) {
        const conflict = frame.statusCode === 409 || frame.statusCode === 428;
        failure = { kind: conflict ? "conflict" : "failed", code: frame.error.code };
        intentEnded = frame.statusCode < 500;
      } else {
        comment = frame.result;
      }
    } catch {
      failure = { kind: "requestFailed", code: null };
      intentEnded = false;
    }
    if (this.disposed) return;
    if (intentEnded) this.intentId = null;
    if (comment === null) {
      this.set({ ...this.state, submitting: false, failure });
      return;
    }
    this.set({
      ...this.state,
      submitting: false,
      text: "",
      failure: null,
      comments: [...this.state.comments, comment].slice(-MAX_SESSION_COMMENTS),
    });
    await this.detail.reload();
  }

  /** Conflict path: the user chose to reload; the typed text stays. */
  reload(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.set({ ...this.state, failure: null });
    return this.detail.reload();
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
  }

  private set(next: IssueCommentState): void {
    this.state = next;
    for (const l of this.listeners) l();
  }
}
