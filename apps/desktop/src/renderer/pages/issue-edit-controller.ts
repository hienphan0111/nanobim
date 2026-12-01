import { resolveConflict, type ChangedBy } from "@mach-bim/issue-core";
import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { IssueDto } from "./issue-detail-controller.js";
import { issueEditMessages as m } from "./issue-edit-messages.js";

export type IssueEditApi = { shared: Pick<BridgeApi["shared"], "updateIssue" | "getIssue"> };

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

export type EditField = keyof IssueEditValues;

export interface ConflictField {
  field: EditField;
  changedBy: ChangedBy;
  /** Draft value and current server value, as submitted/stored (not display text). */
  local: string;
  server: string;
}

/** Set while a stale 409 is waiting for the user's decision. */
export interface EditConflict {
  /** The issue became CLOSED: the draft stays read-only and cannot be saved. */
  closed: boolean;
  fields: readonly ConflictField[];
}

export interface IssueEditState {
  conflict: EditConflict | null;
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

function copyField<K extends EditField>(to: IssueEditValues, from: IssueEditValues, field: K): void {
  to[field] = from[field];
}

/** A failed reload of the current issue; the draft is kept either way. */
function conflictLoadMessage(statusCode: number): string {
  if (statusCode === 403) return m.conflictForbidden;
  if (statusCode === 404) return m.conflictNotFound;
  return m.conflictLoadFailed;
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
  private state: IssueEditState = { open: false, values: valuesFrom(null), fieldErrors: {}, submitting: false, message: null, conflict: null };
  private readonly listeners = new Set<() => void>();
  private disposed = false;
  private initialValues = valuesFrom(null);
  private initialEtag: string | undefined;
  private intentId: string | null = null;
  /** Current server version fetched after a stale 409; used until the edit ends. */
  private conflictServer: { values: IssueEditValues; etag: string | undefined } | null = null;
  private etagOverride: string | undefined;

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
    this.conflictServer = null;
    this.etagOverride = undefined;
    this.set({ open: true, values: this.initialValues, fieldErrors: {}, submitting: false, message: null, conflict: null });
  }

  cancel(): void {
    if (this.disposed || this.state.submitting) return;
    this.intentId = null;
    this.conflictServer = null;
    this.etagOverride = undefined;
    this.set({ ...this.state, open: false, fieldErrors: {}, message: null, conflict: null });
  }

  edit(patch: Partial<IssueEditValues>): void {
    if (this.disposed || this.state.submitting || this.state.conflict !== null) return;
    this.intentId = null;
    this.set({ ...this.state, values: { ...this.state.values, ...patch }, fieldErrors: {}, message: null });
  }

  /** "Dùng bản mới": the draft becomes the server values; the form stays open. */
  useServer(): void {
    const server = this.conflictServer;
    if (this.disposed || this.state.submitting || server === null || this.state.conflict === null) return;
    this.adoptServerBase(server);
    this.set({ ...this.state, values: server.values, conflict: null, fieldErrors: {}, message: null });
  }

  /** "Lưu bản của tôi": a new attempt with the fetched ETag and a new intent id. */
  async keepMine(): Promise<void> {
    const server = this.conflictServer;
    if (this.disposed || this.state.submitting || server === null || this.state.conflict === null || this.state.conflict.closed) return;
    this.adoptServerBase(server);
    // Fields only the server changed take the server value: "mine" must not undo someone else's edit.
    const values = { ...this.state.values };
    for (const f of this.state.conflict.fields) if (f.changedBy === "server") copyField(values, server.values, f.field);
    this.set({ ...this.state, values, conflict: null, message: null });
    await this.submit();
  }

  private adoptServerBase(server: { values: IssueEditValues; etag: string | undefined }): void {
    this.initialValues = server.values;
    this.etagOverride = server.etag;
    this.intentId = null;
  }

  private async loadConflict(draft: IssueEditValues): Promise<void> {
    let message: string | null = null;
    let conflict: EditConflict | null = null;
    try {
      const frame = await this.api.shared.getIssue({ path: { projectId: this.projectId, issueId: this.issueId } });
      if ("error" in frame) {
        message = conflictLoadMessage(frame.statusCode);
      } else if (frame.result.projectId !== this.projectId || frame.result.id !== this.issueId || frame.etag === undefined) {
        message = m.conflictLoadFailed;
      } else {
        const server = valuesFrom(frame.result);
        const resolution = resolveConflict({ ...draft }, { ...this.initialValues }, { ...server });
        const fields: ConflictField[] = resolution.fields.map((f) => ({
          field: f.field as EditField,
          changedBy: f.changedBy,
          local: String(f.local ?? ""),
          server: String(f.server ?? ""),
        }));
        this.conflictServer = { values: server, etag: frame.etag };
        conflict = { closed: frame.result.status === "CLOSED", fields };
      }
    } catch {
      message = m.conflictLoadFailed;
    }
    if (this.disposed) return;
    this.set({ ...this.state, submitting: false, fieldErrors: {}, message, conflict });
  }

  async submit(): Promise<void> {
    if (this.disposed || this.state.submitting || !this.state.open || !this.canSubmit() || this.state.conflict !== null) return;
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
    const header = this.etagOverride !== undefined ? { "If-Match": this.etagOverride } : this.detail.ifMatch();
    if (header === undefined) return;
    // A comment or transition can reload this detail while the edit form remains open.
    // Never pair the old draft with a newer ETag and silently overwrite concurrent edits.
    if (this.etagOverride === undefined && header["If-Match"] !== this.initialEtag) {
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
    let conflicted = false;
    let closed = false;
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
        const { code } = frame.error;
        if (frame.statusCode === 403) message = m.forbidden;
        else if (frame.statusCode === 409 && code === "ISSUE_CLOSED") {
          closed = true;
        } else if (frame.statusCode === 409 && code === "PRECONDITION_FAILED_STALE") {
          conflicted = true;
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
      this.etagOverride = undefined;
      this.conflictServer = null;
      this.set({ ...this.state, open: false, submitting: false, fieldErrors: {}, message: null, conflict: null });
      this.detail.applyIssue(updated, updatedEtag);
      this.onUpdated();
      if (updatedEtag === undefined) await this.detail.reload();
      return;
    }
    if (closed) {
      // The draft stays visible but read-only; the reload shows the closed issue.
      this.conflictServer = null;
      this.set({ ...this.state, submitting: false, fieldErrors: {}, message: null, conflict: { closed: true, fields: [] } });
      await this.detail.reload();
      return;
    }
    if (conflicted) {
      await this.loadConflict(values);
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
