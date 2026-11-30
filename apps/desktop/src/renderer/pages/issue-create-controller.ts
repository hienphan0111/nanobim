import type { BridgeApi } from "@mach-bim/desktop-preload";
import { validateIssueCreate, type Severity } from "@mach-bim/issue-core";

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
}

/** Body of createIssue for a form; `source` and `viewpointId` come from the caller. */
export function buildIssueCreateBody<S extends object>(values: IssueCreateValues, source: S, extra: { viewpointId?: string; findingId?: string; duplicateReason?: string } = {}) {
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
  ) {
    this.state = {
      values: { title: "", description: "", severity: "MEDIUM", assigneeId: userId ?? "", dueDate: "", ...initialValues },
      fieldErrors: {},
      submitting: false,
      error: null,
    };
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
    if (this.disposed || this.state.submitting || !this.canSubmit()) return;
    const { values } = this.state;
    // With an injected onSubmit the real source comes from the caller; only the form fields are checked here.
    const body = buildIssueCreateBody(values, { kind: "GENERAL" as const });
    const checked = validateIssueCreate(body);
    if (!checked.ok) {
      const fieldErrors: Record<string, string> = {};
      for (const e of checked.errors) fieldErrors[e.path] ??= e.code;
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
    // Only a lost reply or a 5xx may be retried under the same intent; any 4xx verdict ends it.
    let intentEnded = false;
    try {
      const frame = await this.api.shared.createIssue({ path: { projectId: this.projectId }, body }, { intentId });
      if ("error" in frame) {
        error = frame.error.code;
        intentEnded = frame.statusCode < 500;
      } else {
        intentEnded = true;
      }
    } catch (e) {
      error = typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : "REQUEST_FAILED";
    }
    if (this.disposed) return;
    if (intentEnded) this.intent = null;
    this.set({ submitting: false, error });
    if (error === null) this.onCreated();
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
  }

  private set(patch: Partial<IssueCreateState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }
}
