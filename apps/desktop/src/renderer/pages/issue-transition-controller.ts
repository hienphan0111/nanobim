import type { BridgeApi } from "@mach-bim/desktop-preload";
import {
  buildTransitionRequest,
  describeTransitionError,
  type TransitionErrorMessageKey,
} from "@mach-bim/issue-core";
import type { IssueDto } from "./issue-detail-controller.js";

export const TRANSITION_ACTIONS = ["TRIAGE", "START", "SUBMIT", "VERIFY_CLOSE", "REOPEN", "REASSIGN"] as const;
export type TransitionAction = (typeof TRANSITION_ACTIONS)[number];

export type IssueTransitionApi = { shared: Pick<BridgeApi["shared"], "transitionIssue"> };

/** The slice of the detail controller a transition needs. */
export interface TransitionDetail {
  ifMatch(): { "If-Match": string } | undefined;
  applyIssue(issue: IssueDto): void;
  reload(): Promise<void>;
}

export interface IssueTransitionState {
  action: TransitionAction;
  note: string;
  newAssigneeId: string;
  submitting: boolean;
  /** Field path -> contract error code; nothing was sent when non-empty. */
  fieldErrors: Record<string, string>;
  failure: { messageKey: TransitionErrorMessageKey | "requestFailed"; code: string | null; conflict: boolean } | null;
}

/**
 * Builds and sends one shared.transitionIssue per submission. The server decides whether
 * the transition is allowed; failures are shown, never retried automatically.
 */
export class IssueTransitionController {
  private state: IssueTransitionState = {
    action: "TRIAGE",
    note: "",
    newAssigneeId: "",
    submitting: false,
    fieldErrors: {},
    failure: null,
  };
  private readonly listeners = new Set<() => void>();
  private intentId: string | null = null;
  private disposed = false;

  constructor(
    private readonly api: IssueTransitionApi,
    private readonly detail: TransitionDetail,
    private readonly projectId: string,
    private readonly issueId: string,
    private readonly newIntentId: () => string = () => globalThis.crypto.randomUUID(),
    /** Offline gate: false makes submit() a no-op that sends nothing. */
    private readonly canSubmit: () => boolean = () => true,
    /** Called once a transition was accepted by the server (the list refreshes its counts). */
    private readonly onTransitioned: () => void = () => {},
  ) {}

  getState = (): IssueTransitionState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Any field edit ends the current intent; the next submit gets a new one. */
  edit(patch: Partial<Pick<IssueTransitionState, "action" | "note" | "newAssigneeId">>): void {
    if (this.disposed || this.state.submitting) return;
    this.intentId = null;
    this.set({ ...this.state, ...patch, fieldErrors: {} });
  }

  async submit(): Promise<void> {
    if (this.disposed || this.state.submitting || !this.canSubmit()) return;
    const { action, note, newAssigneeId } = this.state;
    const built = buildTransitionRequest(this.issueId, action, {
      note,
      evidenceRevisionIds: [],
      ...(action === "REASSIGN" ? { newAssigneeId } : {}),
    });
    if (!built.ok) {
      this.set({
        ...this.state,
        fieldErrors: Object.fromEntries(built.errors.map((e) => [e.path, e.code])),
        failure: null,
      });
      return;
    }
    const header = this.detail.ifMatch();
    if (header === undefined) return;
    this.intentId ??= this.newIntentId();
    const intentId = this.intentId;
    this.set({ ...this.state, submitting: true, fieldErrors: {}, failure: null });
    let failure: IssueTransitionState["failure"] = null;
    let issue: IssueDto | null = null;
    // Only a lost reply or a 5xx may be retried under the same intent; any other verdict
    // ends it. Main binds the intent to the payload, so reusing it after a reload with a
    // new If-Match would be refused as IDEMPOTENCY_CONFLICT.
    let intentEnded = true;
    try {
      const frame = await this.api.shared.transitionIssue(
        {
          path: { projectId: this.projectId, issueId: this.issueId },
          header,
          body: built.request.body as Parameters<IssueTransitionApi["shared"]["transitionIssue"]>[0]["body"],
        },
        { intentId },
      );
      if ("error" in frame) {
        const d = describeTransitionError(frame);
        const conflict = frame.statusCode === 409 || frame.statusCode === 428;
        failure = { messageKey: conflict ? "issue.transition.conflict" : d.messageKey, code: d.code, conflict };
        intentEnded = frame.statusCode < 500;
      } else {
        issue = frame.result;
      }
    } catch {
      failure = { messageKey: "requestFailed", code: null, conflict: false };
      intentEnded = false;
    }
    if (this.disposed) return;
    if (intentEnded) this.intentId = null;
    this.set({ ...this.state, submitting: false, failure });
    if (issue !== null) {
      this.detail.applyIssue(issue);
      this.onTransitioned();
      await this.detail.reload();
    }
  }

  /** Conflict path: the user chose to reload; the note stays as typed. */
  reload(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.set({ ...this.state, failure: null });
    return this.detail.reload();
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
  }

  private set(next: IssueTransitionState): void {
    this.state = next;
    for (const l of this.listeners) l();
  }
}
