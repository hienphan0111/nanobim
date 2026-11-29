import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { IssueDto } from "./issue-detail-controller.js";
import { issueEditMessages as m } from "./issue-edit-messages.js";

export type IssueEditApi = { shared: Pick<BridgeApi["shared"], "updateIssue"> };

export const EDIT_SEVERITIES = ["LOW", "MEDIUM", "HIGH", "CRITICAL"] as const;
export type EditSeverity = (typeof EDIT_SEVERITIES)[number];

/** The slice of the detail controller an edit needs. */
export interface EditDetail {
  ifMatch(): { "If-Match": string } | undefined;
  applyIssue(issue: IssueDto, etag?: string): void;
  reload(): Promise<void>;
}

export interface IssueEditValues {
  title: string;
  description: string;
  severity: EditSeverity;
  /** YYYY-MM-DD or empty (clears the due date). */
  dueDate: string;
}

export interface IssueEditState {
  open: boolean;
  values: IssueEditValues;
  /** JSON pointer within the body (e.g. "/title") -> message. */
  fieldErrors: Readonly<Record<string, string>>;
  submitting: boolean;
  /** Form-level message of the last failed submit, or null. */
  message: string | null;
}

type UpdateBody = Parameters<IssueEditApi["shared"]["updateIssue"]>[0]["body"];

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isCalendarDate(v: string): boolean {
  const match = DATE.exec(v);
  if (match === null) return false;
  const d = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return d.toISOString().slice(0, 10) === v;
}

function valuesFrom(issue: IssueDto | null): IssueEditValues {
  return {
    title: issue?.title ?? "",
    description: issue?.description ?? "",
    severity: issue?.severity ?? "MEDIUM",
    dueDate: issue?.dueDate ?? "",
  };
}

/** Pure: client-side shape checks only; the server stays the authority. */
export function validateEditValues(values: IssueEditValues): Record<string, string> {
  const errors: Record<string, string> = {};
  const title = values.title.trim();
  if (title.length < 1 || title.length > 200) errors["/title"] = m.fieldErrors["/title"]!;
  if (values.description.length > 10000) errors["/description"] = m.fieldErrors["/description"]!;
  if (!(EDIT_SEVERITIES as readonly string[]).includes(values.severity)) errors["/severity"] = m.fieldErrors["/severity"]!;
  if (values.dueDate !== "" && !isCalendarDate(values.dueDate)) errors["/dueDate"] = m.fieldErrors["/dueDate"]!;
  return errors;
}

/**
 * Edit form for one issue. Sends only changed fields with the detail's current If-Match; never
 * retries and never invents an ETag. dispose() makes a late reply a no-op.
 */
export class IssueEditController {
  private state: IssueEditState = { open: false, values: valuesFrom(null), fieldErrors: {}, submitting: false, message: null };
  private readonly listeners = new Set<() => void>();
  private disposed = false;
  private initialValues = valuesFrom(null);
  private initialEtag: string | undefined;
  private intentId: string | null = null;

  constructor(
    private readonly api: IssueEditApi,
    private readonly detail: EditDetail,
    private readonly getIssue: () => IssueDto | null,
    private readonly projectId: string,
    private readonly issueId: string,
    private readonly newIntentId: () => string = () => globalThis.crypto.randomUUID(),
    /** Offline gate: false makes submit() a no-op that sends nothing. */
    private readonly canSubmit: () => boolean = () => true,
    /** Called once an edit was accepted (the list refreshes its counts). */
    private readonly onUpdated: () => void = () => {},
  ) {}

  getState = (): IssueEditState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  openForm(): void {
    const issue = this.getIssue();
    if (this.disposed || this.state.submitting || issue === null || issue.status === "CLOSED") return;
    this.initialEtag = this.detail.ifMatch()?.["If-Match"];
    if (this.initialEtag === undefined) return;
    this.initialValues = valuesFrom(issue);
    this.intentId = null;
    this.set({ open: true, values: this.initialValues, fieldErrors: {}, submitting: false, message: null });
  }

  cancel(): void {
    if (this.disposed || this.state.submitting) return;
    this.intentId = null;
    this.set({ ...this.state, open: false, fieldErrors: {}, message: null });
  }

  edit(patch: Partial<IssueEditValues>): void {
    if (this.disposed || this.state.submitting) return;
    this.intentId = null;
    this.set({ ...this.state, values: { ...this.state.values, ...patch }, fieldErrors: {}, message: null });
  }

  async submit(): Promise<void> {
    if (this.disposed || this.state.submitting || !this.state.open || !this.canSubmit()) return;
    const issue = this.getIssue();
    if (issue === null) return;
    const fieldErrors = validateEditValues(this.state.values);
    if (Object.keys(fieldErrors).length > 0) {
      this.set({ ...this.state, fieldErrors, message: null });
      return;
    }
    const { values } = this.state;
    const body: UpdateBody = {};
    const title = values.title.trim();
    if (title !== this.initialValues.title) body.title = title;
    if (values.description !== this.initialValues.description) body.description = values.description;
    if (values.severity !== this.initialValues.severity) body.severity = values.severity;
    const due = values.dueDate === "" ? null : values.dueDate;
    if (values.dueDate !== this.initialValues.dueDate) body.dueDate = due;
    if (Object.keys(body).length === 0) {
      this.set({ ...this.state, open: false, fieldErrors: {}, message: null });
      return;
    }
    const header = this.detail.ifMatch();
    if (header === undefined) return;
    // A comment or transition can reload this detail while the edit form remains open.
    // Never pair the old draft with a newer ETag and silently overwrite concurrent edits.
    if (header["If-Match"] !== this.initialEtag) {
      this.intentId = null;
      this.set({ ...this.state, open: false, fieldErrors: {}, message: m.stale });
      await this.detail.reload();
      return;
    }
    this.intentId ??= this.newIntentId();
    this.set({ ...this.state, submitting: true, fieldErrors: {}, message: null });
    let updated: IssueDto | null = null;
    let updatedEtag: string | undefined;
    let intentEnded = true;
    let message: string | null = null;
    const fields: Record<string, string> = {};
    let reload = false;
    try {
      const frame = await this.api.shared.updateIssue(
        {
          path: { projectId: this.projectId, issueId: this.issueId },
          header,
          body,
        },
        { intentId: this.intentId },
      );
      if ("error" in frame) {
        intentEnded = frame.statusCode < 500;
        const { code, message: serverMessage } = frame.error;
        if (frame.statusCode === 403) message = m.forbidden;
        else if (frame.statusCode === 409 && code === "ISSUE_CLOSED") {
          message = serverMessage || m.closedFallback;
          reload = true;
        } else if (frame.statusCode === 409 || frame.statusCode === 428) {
          message = m.stale;
          reload = true;
        } else if (frame.statusCode === 422) {
          for (const e of frame.error.fieldErrors ?? []) {
            const path = e.path.replace(/^\/body/, "");
            fields[path] ??= m.fieldErrors[path] ?? m.invalidField;
          }
          if (Object.keys(fields).length === 0) message = m.failed;
        } else message = m.failed;
      } else {
        updated = frame.result;
        updatedEtag = frame.etag;
      }
    } catch {
      message = m.failed;
      intentEnded = false;
    }
    if (this.disposed) return;
    if (intentEnded) this.intentId = null;
    if (updated !== null) {
      this.set({ ...this.state, open: false, submitting: false, fieldErrors: {}, message: null });
      this.detail.applyIssue(updated, updatedEtag);
      this.onUpdated();
      if (updatedEtag === undefined) await this.detail.reload();
      return;
    }
    if (reload) {
      // Unsaved edits are discarded and the form closes; the reload brings the current version.
      this.set({ ...this.state, open: false, submitting: false, fieldErrors: {}, message });
      await this.detail.reload();
      return;
    }
    this.set({ ...this.state, submitting: false, fieldErrors: fields, message });
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
  }

  private set(next: IssueEditState): void {
    this.state = next;
    for (const l of this.listeners) l();
  }
}
