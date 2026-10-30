import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import type { ProjectReferencesApi } from "./project-references-controller.js";
import { projectReferencesMessages as msg } from "./project-references-messages.js";

type DocumentDto = BridgeResult<"shared.listDocuments">["items"][number];

export const PICKER_PAGE_SIZE = 100;
export const REFERENCE_CATEGORIES = ["standard", "bim", "guide", "other"] as const;
export type ReferenceCategory = (typeof REFERENCE_CATEGORIES)[number];

/** The slice of the list controller a create needs. */
export interface ReferenceListSink {
  reload(notice?: string): Promise<void>;
}

export interface SourceOption {
  id: string;
  sourceRevisionId: string;
  code: string;
  name: string;
}

export interface ReferenceCreateState {
  sources: readonly SourceOption[];
  /** The picked source, kept even when a later search no longer lists it. */
  chosenSource: SourceOption | null;
  sourcesLoading: boolean;
  sourcesError: boolean;
  documentsTruncated: boolean;
  documentSearch: string;
  owners: readonly string[];
  ownersLoading: boolean;
  ownersError: boolean;
  ownersTruncated: boolean;
  sourceRevisionId: string;
  code: string;
  title: string;
  category: string;
  discipline: string;
  effectiveDate: string;
  ownerId: string;
  /** Message per JSON-pointer path ("/code", "/ownerId", …). */
  fieldErrors: Readonly<Record<string, string>>;
  saving: boolean;
  canSubmit: boolean;
  message: string | null;
  retryable: boolean;
  /** The project is archived: the form is disabled for good. */
  archived: boolean;
  /** A create succeeded; the form should close. */
  done: boolean;
}

const POINTER_PATHS: ReadonlySet<string> = new Set([
  "/code", "/title", "/category", "/ownerId", "/sourceRevisionId", "/discipline", "/effectiveDate",
]);

const isCategory = (v: string): v is ReferenceCategory => (REFERENCE_CATEGORIES as readonly string[]).includes(v);

function isRealDate(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (m === null) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

/**
 * Create-reference form logic for one project. Create a new controller when the project changes;
 * `dispose()` makes every late response a no-op.
 */
export class ReferenceCreateController {
  private readonly listeners = new Set<() => void>();
  private readonly newIntentId: () => string;
  private sources: SourceOption[] = [];
  private chosen: SourceOption | null = null;
  private sourcesLoading = false;
  private sourcesError = false;
  private documentsTruncated = false;
  private documentSearch = "";
  private documentsEpoch = 0;
  private owners: string[] = [];
  private ownersLoading = false;
  private ownersError = false;
  private ownersTruncated = false;
  private sourceRevisionId = "";
  private code = "";
  private title = "";
  private category = "";
  private discipline = "";
  private effectiveDate = "";
  private ownerId = "";
  private serverErrors: Record<string, string> = {};
  private saving = false;
  private message: string | null = null;
  private retryable = false;
  private archived = false;
  private done = false;
  private intent: { id: string; key: string } | null = null;
  private disposed = false;
  private state: ReferenceCreateState;

  constructor(
    private readonly api: ProjectReferencesApi,
    private readonly projectId: string,
    private readonly userId: string | null,
    private readonly references: ReferenceListSink,
    options: { newIntentId?: () => string } = {},
  ) {
    this.newIntentId = options.newIntentId ?? (() => globalThis.crypto.randomUUID());
    this.state = this.snapshot();
  }

  getState = (): ReferenceCreateState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  load(): Promise<void> {
    return Promise.all([this.loadDocuments(), this.loadOwners()]).then(() => undefined);
  }

  setDocumentSearch(q: string): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.documentSearch = q.trim();
    return this.loadDocuments();
  }

  setSource(sourceRevisionId: string): void {
    this.edit("/sourceRevisionId", () => {
      this.sourceRevisionId = sourceRevisionId;
      this.chosen = this.sources.find((s) => s.sourceRevisionId === sourceRevisionId) ?? null;
    });
  }

  setCode(value: string): void {
    this.edit("/code", () => (this.code = value));
  }

  setTitle(value: string): void {
    this.edit("/title", () => (this.title = value));
  }

  setCategory(value: string): void {
    this.edit("/category", () => (this.category = value));
  }

  setDiscipline(value: string): void {
    this.edit("/discipline", () => (this.discipline = value));
  }

  setEffectiveDate(value: string): void {
    this.edit("/effectiveDate", () => (this.effectiveDate = value));
  }

  setOwner(value: string): void {
    this.edit("/ownerId", () => (this.ownerId = value));
  }

  async submit(): Promise<void> {
    if (this.disposed || this.saving || this.archived) return;
    const body = this.buildBody();
    if (body === null) return;
    // Same body => same intent, so a retry after a lost reply is deduped by the server.
    const key = JSON.stringify({ body });
    if (this.intent === null || this.intent.key !== key) this.intent = { id: this.newIntentId(), key };
    const intentId = this.intent.id;
    this.saving = true;
    this.message = null;
    this.retryable = false;
    this.serverErrors = {};
    this.publish();
    let message: string | null = null;
    let retryable = false;
    let archived = false;
    let reloadDocuments = false;
    let created = false;
    const fieldErrors: Record<string, string> = {};
    try {
      const frame = await this.api.shared.createReference({ path: { projectId: this.projectId }, body }, { intentId });
      if ("error" in frame) {
        const { statusCode, error } = frame;
        const code = error.code;
        if (statusCode === 409 && code === "REFERENCE_CODE_CONFLICT") fieldErrors["/code"] = msg.codeConflict;
        else if (statusCode === 409 && code === "SOURCE_NOT_READY") {
          message = msg.sourceNotReady;
          reloadDocuments = true;
        } else if (statusCode === 422 && code === "SOURCE_NOT_FOUND") {
          fieldErrors["/sourceRevisionId"] = msg.sourceNotFound;
          reloadDocuments = true;
        } else if (statusCode === 422 && code === "OWNER_NOT_ELIGIBLE") fieldErrors["/ownerId"] = msg.ownerNotEligible;
        else if (statusCode === 422 && code === "VALIDATION_FAILED") {
          const errors = Array.isArray(error.fieldErrors) ? error.fieldErrors : [];
          let general = errors.length === 0;
          for (const item of errors) {
            const path = typeof item === "object" && item !== null ? (item as { path?: unknown }).path : undefined;
            if (typeof path === "string" && POINTER_PATHS.has(path)) fieldErrors[path] ??= msg.invalidField;
            else general = true;
          }
          if (general) message = msg.validationFailed;
        } else if (statusCode === 409 && code === "PROJECT_ARCHIVED") {
          archived = true;
          message = msg.projectArchived;
        } else if (statusCode === 403) message = msg.createForbidden;
        else if (statusCode >= 500 || code === "OFFLINE" || code === "DEADLINE_EXCEEDED" || error.retryable) {
          message = msg.createRetryable;
          retryable = true;
        } else message = msg.createFailed;
        // A 4xx verdict ends the intent; 5xx and transport failures retry under it.
        if (!retryable) this.intent = null;
      } else if (frame.result.projectId !== this.projectId) {
        message = msg.createFailed;
        this.intent = null;
      } else {
        created = true;
        this.intent = null;
      }
    } catch {
      message = msg.createRetryable;
      retryable = true;
    }
    if (this.disposed) return;
    this.saving = false;
    if (created) {
      void this.references.reload(msg.createSent(body.code));
      this.done = true;
      this.publish();
      return;
    }
    this.serverErrors = fieldErrors;
    this.message = message;
    this.retryable = retryable;
    if (archived) this.archived = true;
    this.publish();
    if (reloadDocuments) {
      await this.loadDocuments(body.sourceRevisionId);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
  }

  private async loadDocuments(rejectedSource?: string): Promise<void> {
    if (this.disposed) return;
    const epoch = ++this.documentsEpoch;
    this.sourcesLoading = true;
    this.sourcesError = false;
    this.publish();
    let sources: SourceOption[] | null = null;
    let truncated = false;
    try {
      const query: { status: string; limit: number; q?: string } = { status: "READY", limit: PICKER_PAGE_SIZE };
      if (this.documentSearch !== "") query.q = this.documentSearch;
      const frame = await this.api.shared.listDocuments({ path: { projectId: this.projectId }, query });
      if (!("error" in frame)) {
        sources = frame.result.items
          .filter((d: DocumentDto) => d.projectId === this.projectId && d.state === "READY")
          .map((d) => ({ id: d.id, sourceRevisionId: d.sourceRevisionId, code: d.code, name: d.name }));
        truncated = frame.result.nextCursor !== null;
      }
    } catch {
      sources = null;
    }
    if (this.disposed || epoch !== this.documentsEpoch) return;
    this.sourcesLoading = false;
    if (sources === null) this.sourcesError = true;
    else {
      this.sources = sources;
      this.documentsTruncated = truncated;
      // Only the accepted recovery response can clear the source that was rejected.
      // Failed or superseded requests, and newer user selections, keep the draft.
      if (rejectedSource !== undefined && this.sourceRevisionId === rejectedSource &&
          !sources.some((s) => s.sourceRevisionId === rejectedSource)) {
        this.sourceRevisionId = "";
        this.chosen = null;
      }
    }
    this.publish();
  }

  private async loadOwners(): Promise<void> {
    if (this.disposed) return;
    this.ownersLoading = true;
    this.ownersError = false;
    this.publish();
    let owners: string[] | null = null;
    let truncated = false;
    try {
      const frame = await this.api.shared.listMembers({ path: { projectId: this.projectId }, query: { limit: PICKER_PAGE_SIZE } });
      if (!("error" in frame)) {
        owners = frame.result.items
          .filter((m) => m.active === true && m.roles.some((r) => r !== "VIEWER"))
          .map((m) => m.userId);
        // shortcut: members beyond the first 100 are not offered until listMembers has a search.
        truncated = frame.result.nextCursor !== null;
      }
    } catch {
      owners = null;
    }
    if (this.disposed) return;
    this.ownersLoading = false;
    if (owners === null) this.ownersError = true;
    else {
      this.owners = owners;
      this.ownersTruncated = truncated;
      if (this.ownerId === "" && this.userId !== null && owners.includes(this.userId)) this.ownerId = this.userId;
    }
    this.publish();
  }

  private edit(path: string, apply: () => void): void {
    if (this.disposed || this.saving || this.archived) return;
    apply();
    delete this.serverErrors[path];
    this.message = null;
    this.retryable = false;
    this.publish();
  }

  private buildBody() {
    const code = this.code.trim();
    const title = this.title.trim();
    const discipline = this.discipline.trim();
    if (this.sourceRevisionId === "" || code === "" || title === "" || this.ownerId === "") return null;
    if (!isCategory(this.category)) return null;
    if (this.effectiveDate !== "" && !isRealDate(this.effectiveDate)) return null;
    return {
      sourceRevisionId: this.sourceRevisionId,
      code,
      title,
      category: this.category,
      ...(discipline !== "" ? { discipline } : {}),
      ...(this.effectiveDate !== "" ? { effectiveDate: this.effectiveDate } : {}),
      ownerId: this.ownerId,
    };
  }

  private clientErrors(): Record<string, string> {
    return this.effectiveDate !== "" && !isRealDate(this.effectiveDate) ? { "/effectiveDate": msg.invalidField } : {};
  }

  private snapshot(): ReferenceCreateState {
    return {
      sources: this.sources,
      chosenSource: this.chosen,
      sourcesLoading: this.sourcesLoading,
      sourcesError: this.sourcesError,
      documentsTruncated: this.documentsTruncated,
      documentSearch: this.documentSearch,
      owners: this.owners,
      ownersLoading: this.ownersLoading,
      ownersError: this.ownersError,
      ownersTruncated: this.ownersTruncated,
      sourceRevisionId: this.sourceRevisionId,
      code: this.code,
      title: this.title,
      category: this.category,
      discipline: this.discipline,
      effectiveDate: this.effectiveDate,
      ownerId: this.ownerId,
      fieldErrors: { ...this.serverErrors, ...this.clientErrors() },
      saving: this.saving,
      canSubmit: !this.saving && !this.archived && this.buildBody() !== null,
      message: this.message,
      retryable: this.retryable,
      archived: this.archived,
      done: this.done,
    };
  }

  private publish(): void {
    this.state = this.snapshot();
    for (const l of [...this.listeners]) l();
  }
}
