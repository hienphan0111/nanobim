import type { BridgeApi } from "@mach-bim/desktop-preload";
import {
  MAX_EVIDENCE_IDS,
  buildTransitionRequest,
  describeTransitionError,
  type TransitionErrorMessageKey,
} from "@mach-bim/issue-core";
import type { IssueDto } from "./issue-detail-controller.js";
import { attachIssueEvidence, type IssueEvidenceApi } from "./issue-evidence-attach.js";

/** Same cap the request builder enforces (issue-transition.json maxItems). */
export const MAX_TRANSITION_EVIDENCE = MAX_EVIDENCE_IDS;

export interface TransitionAttachment {
  revisionId: string;
  fileName: string;
  sizeBytes: number;
}

export type TransitionAttachMessage = "tooMany" | "unsupported-type" | "too-large" | "failed";

/** Optional collaborators of the per-action forms. */
export interface IssueTransitionExtras {
  /** Enables image attachments (SUBMIT, VERIFY_CLOSE). */
  evidenceApi?: IssueEvidenceApi;
  /** Current assignee of the issue, so REASSIGN to the same person is refused early. */
  currentAssigneeId?: () => string | null;
}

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
  /** A per-action form is open (START never opens one: it sends on click). */
  open: boolean;
  attachments: readonly TransitionAttachment[];
  uploading: boolean;
  attachMessage: TransitionAttachMessage | null;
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
    open: false,
    attachments: [],
    uploading: false,
    attachMessage: null,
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
    private readonly extras: IssueTransitionExtras = {},
  ) {}

  private attachGeneration = 0;

  /** Picks an action button: START is one click and sends; the others open their form. */
  choose(action: TransitionAction): void {
    if (this.disposed || this.state.submitting) return;
    this.intentId = null;
    if (action === "START") {
      this.set({ ...this.state, action, note: "", open: false, fieldErrors: {}, failure: null });
      void this.submit();
      return;
    }
    this.set({ ...this.state, action, open: true, fieldErrors: {}, failure: null });
  }

  cancel(): void {
    if (this.disposed || this.state.submitting) return;
    this.intentId = null;
    this.set({ ...this.state, open: false, fieldErrors: {}, failure: null });
  }

  /** pick → upload → finalize one image; a result arriving after dispose is ignored. */
  async attach(): Promise<void> {
    const { evidenceApi } = this.extras;
    if (this.disposed || evidenceApi === undefined || this.state.uploading || this.state.submitting) return;
    if (this.state.attachments.length >= MAX_TRANSITION_EVIDENCE) {
      this.set({ ...this.state, attachMessage: "tooMany" });
      return;
    }
    const generation = ++this.attachGeneration;
    this.set({ ...this.state, uploading: true, attachMessage: null });
    const result = await attachIssueEvidence(evidenceApi, this.projectId);
    if (this.disposed || generation !== this.attachGeneration) return;
    if (result.ok) {
      this.intentId = null;
      this.set({
        ...this.state,
        uploading: false,
        fieldErrors: {},
        attachments: [...this.state.attachments, { revisionId: result.sourceRevisionId, fileName: result.fileName, sizeBytes: result.sizeBytes }],
      });
    } else if (result.kind === "cancelled") {
      this.set({ ...this.state, uploading: false });
    } else {
      this.set({ ...this.state, uploading: false, attachMessage: result.kind });
    }
  }

  /** Only drops the image from the request; the orphan upload is left to the upload sweeper. */
  removeAttachment(index: number): void {
    if (this.disposed || this.state.submitting || index < 0 || index >= this.state.attachments.length) return;
    this.intentId = null;
    this.set({ ...this.state, attachments: this.state.attachments.filter((_, i) => i !== index), fieldErrors: {}, attachMessage: null });
  }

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
    if (this.disposed || this.state.submitting || this.state.uploading || !this.canSubmit()) return;
    const { action, note, newAssigneeId, attachments } = this.state;
    const wantsEvidence = action === "SUBMIT" || action === "VERIFY_CLOSE";
    const built = buildTransitionRequest(
      this.issueId,
      action,
      {
        note,
        evidenceRevisionIds: wantsEvidence ? attachments.map((a) => a.revisionId) : [],
        ...(action === "REASSIGN" ? { newAssigneeId } : {}),
      },
      { currentAssigneeId: this.extras.currentAssigneeId?.() ?? null },
    );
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
    const serverErrors: Record<string, string> = {};
    let stale = false;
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
        stale = frame.statusCode === 409 && frame.error.code === "PRECONDITION_FAILED_STALE";
        if (frame.statusCode === 422) {
          for (const e of d.fieldErrors) {
            const path = e.path.replace(/^\/body(?=\/|$)/, "");
            serverErrors[path] ??= "server";
          }
        }
      } else {
        issue = frame.result;
      }
    } catch {
      failure = { messageKey: "requestFailed", code: null, conflict: false };
      intentEnded = false;
    }
    if (this.disposed) return;
    if (intentEnded) this.intentId = null;
    const succeeded = issue !== null;
    this.set({
      ...this.state,
      submitting: false,
      failure,
      fieldErrors: serverErrors,
      ...(succeeded ? { open: false, note: "", newAssigneeId: "", attachments: [], attachMessage: null } : {}),
    });
    // A stale ETag: fetch the current issue; the draft stays as typed.
    if (stale) await this.detail.reload();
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
    this.attachGeneration++;
    this.listeners.clear();
  }

  private set(next: IssueTransitionState): void {
    this.state = next;
    for (const l of this.listeners) l();
  }
}
