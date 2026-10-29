import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { KeysetListController, type KeysetFrame } from "../keyset-list.js";
import { projectDetailMessages as msg } from "./project-detail-messages.js";

export type ProjectMembersApi = { shared: Pick<BridgeApi["shared"], "listMembers" | "manageMembers"> };

type Member = BridgeResult<"shared.listMembers">["items"][number];
type MemberItem = Member & { id: string };

export const MEMBER_PAGE_SIZE = 50;
export const MEMBER_ROLES = ["PROJECT_MANAGER", "REVIEWER", "ENGINEER", "VIEWER"] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];

const REASON_MAX = 2000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHANGE_PATH = /^\/body\/changes\/0\/(userId|roles|handoverUserId|reason)$/;
const FORM_FIELDS: readonly string[] = ["userId", "roles", "handoverUserId", "reason"];

export interface MemberRow {
  userId: string;
  isSelf: boolean;
  roles: readonly string[];
  roleLabels: readonly string[];
  active: boolean;
  statusLabel: string;
  /** Active rows only; inactive rows have no actions. */
  actions: readonly ("update" | "remove")[];
}

export type MemberFormKind = "add" | "update" | "remove";

export interface MemberForm {
  kind: MemberFormKind;
  userId: string;
  roles: readonly MemberRole[];
  reason: string;
  handoverUserId: string;
}

export interface ProjectMembersState {
  status: "idle" | "loading" | "ready" | "error";
  rows: readonly MemberRow[];
  etag: string | null;
  loadingMore: boolean;
  canLoadMore: boolean;
  form: Readonly<MemberForm> | null;
  /** Active members other than the one being removed, from the loaded pages. */
  handoverCandidates: readonly string[];
  fieldErrors: Readonly<Record<string, string>>;
  submitting: boolean;
  canSubmit: boolean;
  /** Vietnamese text of the last outcome, or null. Server text is never shown. */
  message: string | null;
  retryable: boolean;
}

export interface ProjectMembersOptions {
  selfUserId?: string | null;
  newIntentId?: () => string;
  canSubmit?: () => boolean;
  onProjectArchived?: () => void;
}

type Change = {
  action: "ADD" | "UPDATE" | "REMOVE";
  userId: string;
  roles?: string[];
  handoverUserId?: string;
  reason: string;
};

/**
 * Members of one project: paged list with the newest page's ETag, and single-change
 * add / role change / remove. Late replies (after dispose or a newer reload/submit) are dropped.
 */
export class ProjectMembersController {
  private readonly listeners = new Set<() => void>();
  private readonly list: KeysetListController<MemberItem, { path: { projectId: string }; query: { limit: number; cursor?: string } }>;
  private etag: string | null = null;
  /** Bumped by reload(): a page requested earlier must not set the ETag. */
  private gen = 0;
  private form: MemberForm | null = null;
  private serverErrors: Record<string, string> = {};
  private submitting = false;
  private message: string | null = null;
  private retryable = false;
  private intent: { id: string; key: string } | null = null;
  private opSeq = 0;
  private disposed = false;
  private state: ProjectMembersState;
  private readonly newIntentId: () => string;
  private readonly gate: () => boolean;
  private readonly selfUserId: string | null;

  constructor(
    private readonly api: ProjectMembersApi,
    private readonly projectId: string,
    private readonly options: ProjectMembersOptions = {},
  ) {
    this.selfUserId = options.selfUserId ?? null;
    this.newIntentId = options.newIntentId ?? (() => globalThis.crypto.randomUUID());
    this.gate = options.canSubmit ?? (() => true);
    this.list = new KeysetListController(
      async (payload): Promise<KeysetFrame<MemberItem>> => {
        const gen = this.gen;
        const frame = await this.api.shared.listMembers(payload);
        if ("error" in frame) return frame;
        if (gen === this.gen && !this.disposed) this.etag = frame.etag ?? null;
        return {
          result: {
            items: frame.result.items.map((m) => ({ ...m, id: m.userId })),
            nextCursor: frame.result.nextCursor,
          },
        };
      },
      (cursor) => {
        const query: { limit: number; cursor?: string } = { limit: MEMBER_PAGE_SIZE };
        if (cursor !== null) query.cursor = cursor;
        return { path: { projectId: this.projectId }, query };
      },
    );
    this.state = this.snapshot();
    this.list.subscribe(() => this.publish());
  }

  getState = (): ProjectMembersState => {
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

  /** Loads the first page; also the recovery path after a stale ETag or a rejected cursor. */
  async reload(): Promise<void> {
    if (this.disposed) return;
    this.gen++;
    this.etag = null;
    await this.list.reload();
  }

  load(): Promise<void> {
    return this.reload();
  }

  loadMore(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    return this.list.loadMore();
  }

  openAdd(): void {
    this.open({ kind: "add", userId: "", roles: [], reason: "", handoverUserId: "" });
  }

  openUpdate(userId: string): void {
    const m = this.activeMember(userId);
    if (m === undefined) return;
    const roles = m.roles.filter(isRole);
    this.open({ kind: "update", userId, roles, reason: "", handoverUserId: "" });
  }

  openRemove(userId: string): void {
    if (this.activeMember(userId) === undefined) return;
    this.open({ kind: "remove", userId, roles: [], reason: "", handoverUserId: "" });
  }

  closeForm(): void {
    if (this.disposed || this.submitting) return;
    this.form = null;
    this.serverErrors = {};
    this.message = null;
    this.publish();
  }

  setUserId(value: string): void {
    this.edit("userId", (f) => (f.kind === "add" ? { ...f, userId: value } : f));
  }

  setReason(value: string): void {
    this.edit("reason", (f) => ({ ...f, reason: value }));
  }

  setHandoverUserId(value: string): void {
    this.edit("handoverUserId", (f) => (f.kind === "remove" ? { ...f, handoverUserId: value } : f));
  }

  toggleRole(role: MemberRole, on: boolean): void {
    this.edit("roles", (f) => {
      if (f.kind === "remove") return f;
      const rest = f.roles.filter((r) => r !== role);
      return { ...f, roles: on ? MEMBER_ROLES.filter((r) => r === role || rest.includes(r)) : rest };
    });
  }

  async submit(): Promise<void> {
    if (this.disposed || this.submitting || !this.computeCanSubmit()) return;
    const etag = this.etag;
    const change = this.buildChange();
    if (etag === null || change === null) return;
    // Main hashes the whole payload (If-Match included), so the intent is (change, ETag).
    const key = JSON.stringify({ change, etag });
    if (this.intent === null || this.intent.key !== key) this.intent = { id: this.newIntentId(), key };
    const intentId = this.intent.id;
    const kind = this.form?.kind ?? "add";
    const seq = ++this.opSeq;
    this.submitting = true;
    this.message = null;
    this.retryable = false;
    this.serverErrors = {};
    this.publish();
    let reload = false;
    let message: string | null = null;
    let fieldErrors: Record<string, string> = {};
    let retryable = false;
    let ok = false;
    let archived = false;
    try {
      const frame = await this.api.shared.manageMembers(
        { path: { projectId: this.projectId }, header: { "If-Match": etag }, body: { changes: [change] } },
        { intentId },
      );
      if (this.disposed || seq !== this.opSeq) return;
      if ("error" in frame) {
        const { statusCode } = frame;
        const code = frame.error.code;
        if ((statusCode === 409 && code === "PRECONDITION_FAILED_STALE") || statusCode === 428) {
          reload = true;
          message = msg.membersStale;
        } else if (statusCode === 409 && code === "MEMBER_HAS_OPEN_WORK") message = openWorkMessage(frame.error.details);
        else if (statusCode === 409 && code === "LAST_PROJECT_MANAGER") message = msg.membersLastManager;
        else if (statusCode === 409 && code === "PROJECT_ARCHIVED") {
          message = msg.archived;
          archived = true;
        } else if (statusCode === 422 && code === "MEMBER_ALREADY_ACTIVE") fieldErrors = { userId: msg.memberAlreadyActive };
        else if (statusCode === 422 && code === "MEMBER_NOT_FOUND") {
          reload = true;
          message = msg.memberNotFound;
        } else if (statusCode === 422 && code === "VALIDATION_FAILED") {
          ({ fieldErrors, message } = mapValidation(frame.error.fieldErrors));
        } else if (statusCode === 403) message = msg.forbidden;
        else if (statusCode >= 500 || code === "OFFLINE" || code === "DEADLINE_EXCEEDED" || frame.error.retryable === true) {
          message = msg.retryable;
          retryable = true;
        } else message = msg.failed;
        // Stale keeps the intent only until the ETag changes (the key includes it); transport/5xx retry under it.
        if (!retryable && !reload) this.intent = null;
      } else ok = true;
    } catch {
      message = msg.retryable;
      retryable = true;
    }
    if (this.disposed || seq !== this.opSeq) return;
    if (ok) {
      this.intent = null;
      this.form = null;
      this.message = kind === "add" ? msg.memberAdded : kind === "update" ? msg.memberUpdated : msg.memberRemoved;
      await this.finish(seq, true);
      return;
    }
    this.message = message;
    this.serverErrors = fieldErrors;
    this.retryable = retryable;
    if (reload) {
      await this.finish(seq, false);
      return;
    }
    this.submitting = false;
    this.publish();
    if (archived) this.options.onProjectArchived?.();
  }

  dispose(): void {
    this.disposed = true;
    this.list.dispose();
    this.listeners.clear();
  }

  /** Reloads the list while the form stays locked, then restores the outcome message. */
  private async finish(seq: number, clear: boolean): Promise<void> {
    const keep = this.message;
    const errors = this.serverErrors;
    this.submitting = true;
    this.publish();
    await this.reload();
    if (this.disposed || seq !== this.opSeq) return;
    this.submitting = false;
    this.message = keep;
    this.serverErrors = clear ? {} : errors;
    this.publish();
  }

  private open(form: MemberForm): void {
    if (this.disposed || this.submitting) return;
    this.form = form;
    this.serverErrors = {};
    this.message = null;
    this.retryable = false;
    this.publish();
  }

  private edit(field: string, fn: (f: MemberForm) => MemberForm): void {
    if (this.disposed || this.submitting || this.form === null) return;
    this.form = fn(this.form);
    delete this.serverErrors[field];
    this.message = null;
    this.publish();
  }

  private items(): readonly MemberItem[] {
    return this.list.getState().items;
  }

  private activeMember(userId: string): MemberItem | undefined {
    return this.items().find((m) => m.userId === userId && m.active);
  }

  private trimmed(): { userId: string; reason: string; handoverUserId: string } {
    const f = this.form;
    return {
      userId: f?.userId.trim() ?? "",
      reason: f?.reason.trim() ?? "",
      handoverUserId: f?.handoverUserId.trim() ?? "",
    };
  }

  private clientErrors(): Record<string, string> {
    const f = this.form;
    const out: Record<string, string> = {};
    if (f === null) return out;
    const t = this.trimmed();
    if (f.kind === "add" && t.userId !== "" && !UUID.test(t.userId)) out.userId = msg.memberUserIdInvalid;
    if (f.kind !== "remove" && f.roles.length < 1) out.roles = msg.memberRolesRequired;
    if (f.reason !== "" && t.reason.length > REASON_MAX) out.reason = msg.reasonRequired;
    return out;
  }

  private formValid(): boolean {
    const f = this.form;
    if (f === null) return false;
    const t = this.trimmed();
    if (f.kind === "add" && !UUID.test(t.userId)) return false;
    if (f.kind !== "add" && this.activeMember(f.userId) === undefined) return false;
    if (f.kind !== "remove" && f.roles.length < 1) return false;
    if (f.kind === "remove" && t.handoverUserId !== "" && !this.handoverCandidates().includes(t.handoverUserId)) return false;
    return t.reason.length >= 1 && t.reason.length <= REASON_MAX;
  }

  private buildChange(): Change | null {
    const f = this.form;
    if (f === null || !this.formValid()) return null;
    const t = this.trimmed();
    if (f.kind === "add") return { action: "ADD", userId: t.userId, roles: [...f.roles], reason: t.reason };
    if (f.kind === "update") return { action: "UPDATE", userId: f.userId, roles: [...f.roles], reason: t.reason };
    const change: Change = { action: "REMOVE", userId: f.userId, reason: t.reason };
    if (t.handoverUserId !== "") change.handoverUserId = t.handoverUserId;
    return change;
  }

  private handoverCandidates(): string[] {
    const f = this.form;
    if (f === null || f.kind !== "remove") return [];
    return this.items().filter((m) => m.active && m.userId !== f.userId).map((m) => m.userId);
  }

  private computeCanSubmit(): boolean {
    const list = this.list.getState();
    // The paging helper clears its error when a retry starts; wait for the new page and ETag.
    return this.form !== null && !this.submitting && this.etag !== null && !list.loading && list.error === null
      && this.gate() && this.formValid();
  }

  private snapshot(): ProjectMembersState {
    const l = this.list.getState();
    const rows = l.items.map((m): MemberRow => ({
      userId: m.userId,
      isSelf: this.selfUserId !== null && m.userId === this.selfUserId,
      roles: m.roles,
      roleLabels: m.roles.map((r) => roleLabel(r)),
      active: m.active,
      statusLabel: m.active ? msg.memberActive : msg.memberInactive,
      actions: m.active ? ["update", "remove"] : [],
    }));
    let status: ProjectMembersState["status"] = "idle";
    if (l.error !== null && l.items.length === 0) status = "error";
    else if (this.etag !== null || l.items.length > 0) status = "ready";
    else if (l.loading) status = "loading";
    // A previous mutation outcome must not hide a failure to refresh the list.
    let message = this.message;
    if (l.error !== null) message = l.items.length > 0 ? msg.membersLoadMoreFailed : msg.membersLoadFailed;
    return {
      status,
      rows,
      etag: this.etag,
      loadingMore: l.loading && l.items.length > 0,
      canLoadMore: !l.exhausted && !l.capped && !l.loading && l.nextCursor !== null,
      form: this.form,
      handoverCandidates: this.handoverCandidates(),
      fieldErrors: { ...this.serverErrors, ...this.clientErrors() },
      submitting: this.submitting,
      canSubmit: this.computeCanSubmit(),
      message,
      retryable: this.retryable || l.error !== null,
    };
  }

  private publish(): void {
    if (this.disposed) return;
    this.state = this.snapshot();
    for (const l of [...this.listeners]) l();
  }
}

function isRole(r: string): r is MemberRole {
  return (MEMBER_ROLES as readonly string[]).includes(r);
}

function roleLabel(r: string): string {
  return isRole(r) ? msg.memberRoles[r] : r;
}

function count(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null;
}

function openWorkMessage(details: unknown): string {
  const d = (typeof details === "object" && details !== null ? details : {}) as { openIssueCount?: unknown; pendingApprovalCount?: unknown };
  const issues = count(d.openIssueCount);
  const approvals = count(d.pendingApprovalCount);
  return issues !== null && approvals !== null ? msg.membersOpenWork(issues, approvals) : msg.membersOpenWorkGeneric;
}

function mapValidation(errors: unknown): { fieldErrors: Record<string, string>; message: string | null } {
  const fieldErrors: Record<string, string> = {};
  let general = false;
  const items = Array.isArray(errors) ? errors : [];
  const texts: Record<string, string> = {
    userId: msg.memberUserIdInvalid,
    roles: msg.memberRolesInvalid,
    handoverUserId: msg.memberHandoverInvalid,
    reason: msg.reasonRequired,
  };
  for (const item of items) {
    const { path } = (typeof item === "object" && item !== null ? item : {}) as { path?: unknown };
    const field = typeof path === "string" ? CHANGE_PATH.exec(path)?.[1] : undefined;
    if (field !== undefined && FORM_FIELDS.includes(field)) fieldErrors[field] ??= texts[field] ?? msg.invalidField;
    else general = true;
  }
  return { fieldErrors, message: general || items.length === 0 ? msg.validationFailed : null };
}
