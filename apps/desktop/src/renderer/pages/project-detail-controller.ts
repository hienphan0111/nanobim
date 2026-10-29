import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { buildArchiveProjectPayload, isValidCalendarDate } from "@mach-bim/project-core";
import { isValidTimezone } from "@mach-bim/settings-core";
import { projectDetailMessages as msg } from "./project-detail-messages.js";

export type ProjectDetailApi = { shared: Pick<BridgeApi["shared"], "getProject" | "updateProject" | "archiveProject" | "cloneProject"> };

export type ProjectDto = BridgeResult<"shared.getProject">;

export const DETAIL_FIELDS = ["code", "name", "phase", "mode", "timezone", "startDate", "endDate"] as const;
export type DetailField = (typeof DETAIL_FIELDS)[number];
export type ProjectDetailDraft = Record<DetailField, string>;
export type ProjectChanges = Partial<Record<Exclude<DetailField, "mode">, string>> & { mode?: ProjectDto["mode"] };

const CODE_MAX = 40;
const NAME_MAX = 200;
const REASON_MAX = 2000;
const BODY_PATH = /^\/body\/(\w+)$/;
const FIELD_SET: readonly string[] = DETAIL_FIELDS;

export interface ProjectDetailState {
  status: "idle" | "loading" | "ready" | "error";
  project: ProjectDto | null;
  etag: string | null;
  /** Current form values: loaded project overlaid with the user's edits. */
  draft: Readonly<ProjectDetailDraft>;
  reason: string;
  fieldErrors: Readonly<Record<string, string>>;
  changedFields: readonly DetailField[];
  saving: boolean;
  archived: boolean;
  canSave: boolean;
  canArchive: boolean;
  /** Vietnamese text of the last outcome, or null. Server text is never shown. */
  message: string | null;
  retryable: boolean;
}

export interface ProjectDetailOptions {
  newIntentId?: () => string;
  canSubmit?: () => boolean;
  onProjectUpdated?: (project: ProjectDto) => void;
  onProjectArchived?: (project: ProjectDto) => void;
  onNotFound?: () => void;
}

function fromProject(p: ProjectDto): ProjectDetailDraft {
  return {
    code: p.code,
    name: p.name,
    phase: p.phase ?? "",
    mode: p.mode,
    timezone: p.timezone,
    startDate: p.startDate ?? "",
    endDate: p.endDate ?? "",
  };
}

/**
 * Details of one project: load with ETag, edit metadata (PATCH of changed fields) and archive.
 * Late replies (after dispose or once a newer load/save started) are dropped.
 */
export class ProjectDetailController {
  private readonly listeners = new Set<() => void>();
  private project: ProjectDto | null = null;
  private etag: string | null = null;
  private status: ProjectDetailState["status"] = "idle";
  /** Edited fields only, so untouched fields follow a reload. */
  private edits: Partial<ProjectDetailDraft> = {};
  private reason = "";
  private serverErrors: Record<string, string> = {};
  private saving = false;
  private message: string | null = null;
  private retryable = false;
  private intent: { id: string; key: string } | null = null;
  private loadSeq = 0;
  private opSeq = 0;
  private disposed = false;
  private state: ProjectDetailState;
  private readonly newIntentId: () => string;
  private readonly canSubmit: () => boolean;
  private readonly options: ProjectDetailOptions;

  constructor(
    private readonly api: ProjectDetailApi,
    private readonly projectId: string,
    options: ProjectDetailOptions = {},
  ) {
    this.options = options;
    this.newIntentId = options.newIntentId ?? (() => globalThis.crypto.randomUUID());
    this.canSubmit = options.canSubmit ?? (() => true);
    this.state = this.snapshot();
  }

  getState = (): ProjectDetailState => {
    // The offline gate can change without an edit. Keep snapshots stable otherwise.
    if (!this.disposed) {
      const canSave = this.computeCanSave();
      const canArchive = this.computeCanArchive();
      if (canSave !== this.state.canSave || canArchive !== this.state.canArchive) {
        this.state = { ...this.state, canSave, canArchive };
      }
    }
    return this.state;
  };

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  refreshAvailability(): void {
    if (!this.disposed) this.publishState();
  }

  async load(): Promise<void> {
    if (this.disposed) return;
    // An explicit refresh supersedes any mutation reply still in flight.
    this.opSeq++;
    this.saving = false;
    this.message = null;
    this.retryable = false;
    await this.loadProject();
  }

  private async loadProject(): Promise<void> {
    if (this.disposed) return;
    const seq = ++this.loadSeq;
    this.status = "loading";
    this.publishState();
    let project: ProjectDto | null = null;
    let etag: string | null = null;
    let failure: string | null = null;
    let notFound = false;
    try {
      const frame = await this.api.shared.getProject({ path: { projectId: this.projectId } });
      if ("error" in frame) {
        notFound = frame.statusCode === 404;
        failure = notFound ? msg.notFound : frame.statusCode === 403 ? msg.forbidden : msg.loadFailed;
      } else if (frame.result.id !== this.projectId) failure = msg.loadFailed;
      else {
        project = frame.result;
        etag = frame.etag ?? null;
      }
    } catch {
      failure = msg.loadFailed;
    }
    if (this.disposed || seq !== this.loadSeq) return;
    if (project !== null) {
      this.project = project;
      this.etag = etag;
      this.status = "ready";
      // Drop edits that now equal the server, keep the rest.
      const next: Partial<ProjectDetailDraft> = {};
      const base = fromProject(project);
      for (const f of DETAIL_FIELDS) {
        const v = this.edits[f];
        if (v !== undefined && this.norm(f, v) !== base[f]) next[f] = v;
      }
      this.edits = next;
    } else {
      this.project = null;
      this.etag = null;
      this.status = "error";
      this.message = failure;
    }
    this.publishState();
    if (notFound) this.options.onNotFound?.();
  }

  setField(field: DetailField, value: string): void {
    if (this.disposed || this.saving || !FIELD_SET.includes(field)) return;
    this.edits = { ...this.edits, [field]: value };
    // Reverted fields must follow the server on the next reload.
    if (this.project !== null && this.norm(field, value) === fromProject(this.project)[field]) delete this.edits[field];
    const { [field]: _cleared, ...rest } = this.serverErrors;
    this.serverErrors = rest;
    this.message = null;
    this.publishState();
  }

  setReason(text: string): void {
    if (this.disposed || this.saving) return;
    this.reason = text;
    this.message = null;
    delete this.serverErrors.reason;
    this.publishState();
  }

  async save(): Promise<void> {
    if (this.disposed || this.saving || !this.computeCanSave()) return;
    const etag = this.etag;
    if (etag === null) return;
    const body = this.changes();
    const key = JSON.stringify(body);
    if (this.intent === null || this.intent.key !== key) this.intent = { id: this.newIntentId(), key };
    const intentId = this.intent.id;
    await this.run("update", async () => {
      return this.api.shared.updateProject(
        { path: { projectId: this.projectId }, header: { "If-Match": etag }, body },
        { intentId },
      );
    });
  }

  async archive(): Promise<void> {
    if (this.disposed || this.saving || !this.computeCanArchive()) return;
    const etag = this.etag;
    if (etag === null) return;
    const built = buildArchiveProjectPayload({ projectId: this.projectId, ifMatch: etag, reason: this.reason.trim() });
    if (!built.ok) {
      this.serverErrors = { ...this.serverErrors, reason: msg.reasonRequired };
      this.publishState();
      return;
    }
    const key = `archive:${built.payload.body.reason}`;
    if (this.intent === null || this.intent.key !== key) this.intent = { id: this.newIntentId(), key };
    const intentId = this.intent.id;
    await this.run("archive", async () => this.api.shared.archiveProject(built.payload, { intentId }));
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
  }

  private async run(
    kind: "update" | "archive",
    call: () => Promise<
      | { result: ProjectDto; etag?: string | null }
      | { error: { code: string; retryable?: boolean; fieldErrors?: unknown }; statusCode: number }
    >,
  ): Promise<void> {
    const seq = ++this.opSeq;
    this.saving = true;
    this.message = null;
    this.retryable = false;
    this.serverErrors = {};
    this.publishState();
    let done: { project: ProjectDto; etag: string | null } | null = null;
    let reload = false;
    let notFound = false;
    let message: string | null = null;
    let fieldErrors: Record<string, string> = {};
    let retryable = false;
    try {
      const frame = await call();
      if (this.disposed || seq !== this.opSeq) return;
      if ("error" in frame) {
        const { statusCode } = frame;
        const code = frame.error.code;
        if ((statusCode === 409 && code === "PRECONDITION_FAILED_STALE") || statusCode === 428) {
          reload = true;
          message = msg.stale;
        } else if (statusCode === 409 && code === "PROJECT_CODE_CONFLICT") fieldErrors = { code: msg.codeConflict };
        else if (statusCode === 409 && code === "PROJECT_ARCHIVED") {
          reload = true;
          message = msg.archived;
        } else if (statusCode === 422 && code === "VALIDATION_FAILED") {
          ({ fieldErrors, message } = mapValidation(frame.error.fieldErrors, kind === "archive" ? ["reason"] : FIELD_SET));
        } else if (statusCode === 403) message = msg.forbidden;
        else if (statusCode === 404) {
          notFound = true;
          message = msg.notFound;
        } else if (statusCode >= 500 || code === "OFFLINE" || code === "DEADLINE_EXCEEDED" || frame.error.retryable === true) {
          message = msg.retryable;
          retryable = true;
        } else message = msg.failed;
        // A 4xx verdict ends the intent; 5xx and transport failures retry under it.
        if (!retryable) this.intent = null;
      } else if (frame.result.id !== this.projectId) {
        if (!this.disposed && seq === this.opSeq) {
          this.saving = false;
          this.publishState();
        }
        return;
      } else {
        done = { project: frame.result, etag: frame.etag ?? null };
        this.intent = null;
      }
    } catch {
      message = msg.retryable;
      retryable = true;
    }
    if (this.disposed || seq !== this.opSeq) return;
    if (done !== null) {
      this.loadSeq++;
      this.project = done.project;
      this.etag = done.etag;
      this.status = "ready";
      this.edits = {};
      if (kind === "archive") this.reason = "";
      this.message = null;
      this.saving = false;
      this.publishState();
      if (kind === "update") this.options.onProjectUpdated?.(done.project);
      else this.options.onProjectArchived?.(done.project);
      return;
    }
    this.message = message;
    this.serverErrors = fieldErrors;
    this.retryable = retryable;
    // Stay locked through the reload so nobody submits with the old ETag.
    this.saving = reload;
    this.publishState();
    if (notFound) this.options.onNotFound?.();
    if (reload) {
      const keep = message;
      await this.loadProject();
      if (this.disposed || seq !== this.opSeq) return;
      if (this.status === "ready") this.message = keep;
      this.saving = false;
      this.publishState();
    }
  }

  private norm(field: DetailField, value: string): string {
    return field === "mode" ? value : value.trim();
  }

  private current(): ProjectDetailDraft {
    const base = this.project === null ? fromProject(EMPTY) : fromProject(this.project);
    return { ...base, ...this.edits };
  }

  private changedFields(): DetailField[] {
    if (this.project === null) return [];
    const base = fromProject(this.project);
    const cur = this.current();
    return DETAIL_FIELDS.filter((f) => this.edits[f] !== undefined && this.norm(f, cur[f]) !== base[f])
      .filter((f) => !this.isUnclearable(f, base, cur));
  }

  /** A previously set date cannot be cleared: the contract has no operation for it. */
  private isUnclearable(f: DetailField, base: ProjectDetailDraft, cur: ProjectDetailDraft): boolean {
    return (f === "startDate" || f === "endDate") && base[f] !== "" && cur[f].trim() === "";
  }

  private changes(): ProjectChanges {
    const cur = this.current();
    const out: Record<string, string> = {};
    for (const f of this.changedFields()) out[f] = this.norm(f, cur[f]);
    return out as ProjectChanges;
  }

  private clientErrors(): Record<string, string> {
    const out: Record<string, string> = {};
    if (this.project === null) return out;
    const base = fromProject(this.project);
    const cur = this.current();
    const changed = DETAIL_FIELDS.filter((f) => this.edits[f] !== undefined && this.norm(f, cur[f]) !== base[f]);
    for (const f of changed) {
      const v = this.norm(f, cur[f]);
      if (f === "code" && (v.length < 1 || v.length > CODE_MAX)) out.code = msg.codeRequired;
      else if (f === "name" && (v.length < 1 || v.length > NAME_MAX)) out.name = msg.nameRequired;
      else if (f === "timezone" && !isValidTimezone(v)) out.timezone = msg.invalidTimezone;
      else if (f === "mode" && v !== "DESIGN" && v !== "MODEL_FROM_DESIGN") out.mode = msg.invalidField;
      else if (f === "startDate" || f === "endDate") {
        if (v === "" && base[f] !== "") out[f] = msg.cannotClearDate;
        else if (v !== "" && !isValidCalendarDate(v)) out[f] = f === "startDate" ? msg.invalidStartDate : msg.invalidEndDate;
      }
    }
    const start = this.norm("startDate", cur.startDate);
    const end = this.norm("endDate", cur.endDate);
    if (!out.endDate && !out.startDate && start !== "" && end !== "" && isValidCalendarDate(start) && isValidCalendarDate(end)
      && end < start && (changed.includes("startDate") || changed.includes("endDate"))) out.endDate = msg.endBeforeStart;
    return out;
  }

  private reasonValid(): boolean {
    const n = this.reason.trim().length;
    return n >= 1 && n <= REASON_MAX;
  }

  private get archived(): boolean {
    return this.project?.archived === true;
  }

  private computeCanSave(): boolean {
    return this.status === "ready" && this.project !== null && this.etag !== null && !this.saving && !this.archived
      && this.canSubmit() && this.changedFields().length > 0 && Object.keys(this.clientErrors()).length === 0;
  }

  private computeCanArchive(): boolean {
    return this.status === "ready" && this.project !== null && this.etag !== null && !this.saving && !this.archived
      && this.canSubmit() && this.reasonValid();
  }

  private snapshot(): ProjectDetailState {
    const client = this.clientErrors();
    const reasonLen = this.reason.trim().length;
    const reasonError: Record<string, string> = this.reason !== "" && reasonLen > REASON_MAX ? { reason: msg.reasonRequired } : {};
    return {
      status: this.status,
      project: this.project,
      etag: this.etag,
      draft: this.current(),
      reason: this.reason,
      fieldErrors: { ...this.serverErrors, ...reasonError, ...client },
      changedFields: this.changedFields(),
      saving: this.saving,
      archived: this.archived,
      canSave: this.computeCanSave(),
      canArchive: this.computeCanArchive(),
      message: this.message,
      retryable: this.retryable,
    };
  }

  private publishState(): void {
    this.state = this.snapshot();
    for (const l of [...this.listeners]) l();
  }
}

const EMPTY: ProjectDto = {
  id: "", code: "", name: "", ownerId: "", mode: "DESIGN", timezone: "", archived: false, revision: 0, settingsScopeId: "",
};

/** Maps `/body/<field>` pointers to that field; anything else is a form-level message. */
function mapValidation(errors: unknown, fields: readonly string[]): { fieldErrors: Record<string, string>; message: string | null } {
  const fieldErrors: Record<string, string> = {};
  let general = false;
  const items = Array.isArray(errors) ? errors : [];
  for (const item of items) {
    const { path } = (typeof item === "object" && item !== null ? item : {}) as { path?: unknown };
    const field = typeof path === "string" ? BODY_PATH.exec(path)?.[1] : undefined;
    if (field !== undefined && fields.includes(field)) fieldErrors[field] ??= msg.invalidField;
    else general = true;
  }
  return { fieldErrors, message: general || items.length === 0 ? msg.validationFailed : null };
}
