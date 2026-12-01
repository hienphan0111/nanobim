import type { BridgeApi } from "@mach-bim/desktop-preload";
import { validateIssueCreate, type Severity } from "@mach-bim/issue-core";
import { attachIssueEvidence, type IssueEvidenceApi } from "./issue-evidence-attach.js";

export const MAX_ATTACHMENTS = 10;

type RevisionIds = NonNullable<Parameters<BridgeApi["shared"]["createIssue"]>[0]["body"]["attachmentRevisionIds"]>;
/** The contract types the ids as a tuple of at most 10. */
const isRevisionIds = (ids: string[]): ids is RevisionIds => ids.length <= MAX_ATTACHMENTS;

export interface CreateAttachment {
  revisionId: string;
  fileName: string;
  sizeBytes: number;
}

export type AttachMessage = "tooMany" | "unsupported-type" | "too-large" | "failed";

/** Optional extras of the general (non fixed-source) form. */
export interface IssueCreateExtras {
  /** Enables "Đính kèm ảnh". */
  evidenceApi?: IssueEvidenceApi;
  /** Assignable user ids; null while the directory is unavailable (nothing is checked then). */
  assignableIds?: () => readonly string[] | null;
}

export type IssueCreateApi = { shared: Pick<BridgeApi["shared"], "createIssue"> };

export const CREATE_SEVERITIES: readonly Severity[] = ["LOW", "MEDIUM", "HIGH", "CRITICAL"];

export interface IssueCreateValues {
  title: string;
  description: string;
  severity: Severity;
  assigneeId: string;
  /** YYYY-MM-DD or empty; a plain calendar date, never converted through local time. */
  dueDate: string;
}

export interface IssueCreateState {
  values: IssueCreateValues;
  /** Schema error code per JSON-pointer path (e.g. "/title"); nothing is sent while non-empty. */
  fieldErrors: Readonly<Record<string, string>>;
  submitting: boolean;
  /** Bridge/server error code of the last failed submit, or null. */
  error: string | null;
  attachments: readonly CreateAttachment[];
  /** An upload is in progress: submit and further attaching are disabled. */
  uploading: boolean;
  attachMessage: AttachMessage | null;
}

/** Body of createIssue for a form; `source` and `viewpointId` come from the caller. */
export function buildIssueCreateBody<S extends object>(values: IssueCreateValues, source: S, extra: { viewpointId?: string; findingId?: string; duplicateReason?: string; attachmentRevisionIds?: RevisionIds } = {}) {
  return {
    title: values.title,
    description: values.description,
    severity: values.severity,
    assigneeId: values.assigneeId,
    source,
    ...(values.dueDate === "" ? {} : { dueDate: values.dueDate }),
    ...extra,
  };
}

/**
 * Create-issue form for one project (GENERAL source). Create a new controller when the
 * project changes; dispose() makes a late reply a no-op, so it never triggers `onCreated`.
 */
export class IssueCreateController {
  private state: IssueCreateState;
  private readonly listeners = new Set<() => void>();
  private intent: { id: string; key: string } | null = null;
  private disposed = false;

  constructor(
    private readonly api: IssueCreateApi,
    private readonly projectId: string,
    userId: string | null,
    private readonly onCreated: () => void,
    private readonly newIntentId: () => string = () => globalThis.crypto.randomUUID(),
    /** Offline gate: false makes submit() a no-op that sends nothing. */
    private readonly canSubmit: () => boolean = () => true,
    /** Fixed-source mode: receives the validated values instead of posting createIssue. */
    private readonly onSubmit?: (values: IssueCreateValues) => void | Promise<void>,
    /** Prefill for the form; read once at construction. */
    initialValues?: Partial<IssueCreateValues>,
    private readonly extras: IssueCreateExtras = {},
  ) {
    this.state = {
      values: { title: "", description: "", severity: "MEDIUM", assigneeId: userId ?? "", dueDate: "", ...initialValues },
      fieldErrors: {},
      submitting: false,
      error: null,
      attachments: [],
      uploading: false,
      attachMessage: null,
    };
  }

  private attachGeneration = 0;

  /** pick → upload → finalize one image; a result arriving after dispose is ignored. */
  async attach(): Promise<void> {
    const { evidenceApi } = this.extras;
    if (this.disposed || evidenceApi === undefined || this.state.uploading || this.state.submitting) return;
    if (this.state.attachments.length >= MAX_ATTACHMENTS) {
      this.set({ attachMessage: "tooMany" });
      return;
    }
    const generation = ++this.attachGeneration;
    this.set({ uploading: true, attachMessage: null });
    const result = await attachIssueEvidence(evidenceApi, this.projectId);
    if (this.disposed || generation !== this.attachGeneration) return;
    if (result.ok) {
      this.set({
        uploading: false,
        fieldErrors: {},
        attachments: [...this.state.attachments, { revisionId: result.sourceRevisionId, fileName: result.fileName, sizeBytes: result.sizeBytes }],
      });
    } else if (result.kind === "cancelled") {
      this.set({ uploading: false });
    } else {
      this.set({ uploading: false, attachMessage: result.kind });
    }
  }

  /** Only drops the image from the request; the orphan upload is left to the upload sweeper. */
  removeAttachment(index: number): void {
    if (this.disposed || this.state.submitting || index < 0 || index >= this.state.attachments.length) return;
    this.set({ attachments: this.state.attachments.filter((_, i) => i !== index), fieldErrors: {}, attachMessage: null });
  }

  getState = (): IssueCreateState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  setField<K extends keyof IssueCreateValues>(field: K, value: IssueCreateValues[K]): void {
    if (this.disposed || this.state.values[field] === value) return;
    this.set({ values: { ...this.state.values, [field]: value }, fieldErrors: {}, error: null });
  }

  async submit(): Promise<void> {
    if (this.disposed || this.state.submitting || this.state.uploading || !this.canSubmit()) return;
    const { values, attachments } = this.state;
    // With an injected onSubmit the real source comes from the caller; only the form fields are checked here.
    const ids = attachments.map((a) => a.revisionId);
    const body = buildIssueCreateBody(values, { kind: "GENERAL" as const },
      ids.length > 0 && isRevisionIds(ids) ? { attachmentRevisionIds: ids } : {});
    const checked = validateIssueCreate(body);
    const fieldErrors: Record<string, string> = {};
    if (!checked.ok) for (const e of checked.errors) fieldErrors[e.path] ??= e.code;
    const assignable = this.extras.assignableIds?.() ?? null;
    if (fieldErrors["/assigneeId"] === undefined && assignable !== null && !assignable.includes(values.assigneeId)) {
      fieldErrors["/assigneeId"] = "notAssignable";
    }
    if (Object.keys(fieldErrors).length > 0) {
      this.set({ fieldErrors, error: null });
      return;
    }
    if (this.onSubmit !== undefined) {
      this.set({ fieldErrors: {}, error: null });
      await this.onSubmit(values);
      return;
    }
    // Same body => same intentId, so a retry after a network/5xx error is deduped by the server.
    const key = JSON.stringify(body);
    if (this.intent === null || this.intent.key !== key) this.intent = { id: this.newIntentId(), key };
    const intentId = this.intent.id;
    this.set({ fieldErrors: {}, submitting: true, error: null });
    let error: string | null = null;
    const serverErrors: Record<string, string> = {};
    // Only a lost reply or a 5xx may be retried under the same intent; any 4xx verdict ends it.
    let intentEnded = false;
    try {
      const frame = await this.api.shared.createIssue({ path: { projectId: this.projectId }, body }, { intentId });
      if ("error" in frame) {
        error = frame.error.code;
        intentEnded = frame.statusCode < 500;
        if (frame.statusCode === 422) {
          const items: unknown = (frame.error as { fieldErrors?: unknown }).fieldErrors;
          for (const item of Array.isArray(items) ? items : []) {
            const path = typeof item === "object" && item !== null ? (item as { path?: unknown }).path : undefined;
            if (typeof path === "string" && /^\/(title|description|severity|assigneeId|dueDate|attachmentRevisionIds\/\d+)$/.test(path)) {
              serverErrors[path] ??= "server";
            }
          }
        }
      } else {
        intentEnded = true;
      }
    } catch (e) {
      error = typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : "REQUEST_FAILED";
    }
    if (this.disposed) return;
    if (intentEnded) this.intent = null;
    this.set({ submitting: false, error, fieldErrors: serverErrors });
    if (error === null) this.onCreated();
  }

  dispose(): void {
    this.disposed = true;
    this.attachGeneration++;
    this.listeners.clear();
  }

  private set(patch: Partial<IssueCreateState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }
}
