import type { BridgeApi } from "@mach-bim/desktop-preload";
import { buildCloneProjectPayload } from "@mach-bim/project-core";
import type { ProjectDto } from "./project-detail-controller.js";
import { projectDetailMessages as msg } from "./project-detail-messages.js";

export type ProjectCloneApi = { shared: Pick<BridgeApi["shared"], "cloneProject"> };

export interface ProjectCloneDraft {
  newCode: string;
  newName: string;
  copyConfig: boolean;
  copyTemplates: boolean;
}

export interface ProjectCloneState {
  draft: Readonly<ProjectCloneDraft>;
  fieldErrors: Readonly<Record<string, string>>;
  submitting: boolean;
  canSubmit: boolean;
  /** Vietnamese text of the last failure, or null. Server text is never shown. */
  message: string | null;
  retryable: boolean;
}

export interface ProjectCloneOptions {
  newIntentId?: () => string;
  canSubmit?: () => boolean;
  /** ETag of the source project as currently loaded by the panel; read at submit time. */
  getEtag: () => string | null;
  /** Fires when a submit starts and ends, so the panel can hold back other writes. */
  onSubmittingChange?: (submitting: boolean) => void;
  /** The source is stale: the panel should reload `getProject`. */
  onStale?: () => void;
  onCloned?: (project: ProjectDto) => void;
  onNotFound?: () => void;
}

const CODE_MAX = 40;
const NAME_MAX = 200;
const BODY_PATH = /^\/body\/(newCode|newName)$/;
const INITIAL: ProjectCloneDraft = { newCode: "", newName: "", copyConfig: true, copyTemplates: false };

/** Clone form of one source project. Late replies (after dispose or a newer submit) are dropped. */
export class ProjectCloneController {
  private readonly listeners = new Set<() => void>();
  private draft: ProjectCloneDraft = { ...INITIAL };
  private touched = new Set<"newCode" | "newName">();
  private serverErrors: Record<string, string> = {};
  private submitting = false;
  private message: string | null = null;
  private retryable = false;
  private intent: { id: string; key: string } | null = null;
  /** ETag the server called stale: no submit until the panel holds a different one. */
  private staleEtag: string | null = null;
  private seq = 0;
  private disposed = false;
  private state: ProjectCloneState;
  private readonly newIntentId: () => string;
  private readonly gate: () => boolean;

  constructor(
    private readonly api: ProjectCloneApi,
    private readonly projectId: string,
    private readonly options: ProjectCloneOptions,
  ) {
    this.newIntentId = options.newIntentId ?? (() => globalThis.crypto.randomUUID());
    this.gate = options.canSubmit ?? (() => true);
    this.state = this.snapshot();
  }

  getState = (): ProjectCloneState => {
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

  setField<K extends keyof ProjectCloneDraft>(field: K, value: ProjectCloneDraft[K]): void {
    if (this.disposed || this.submitting) return;
    this.draft = { ...this.draft, [field]: value };
    if (field === "newCode" || field === "newName") {
      this.touched.add(field);
      const { [field]: _cleared, ...rest } = this.serverErrors;
      this.serverErrors = rest;
    }
    this.message = null;
    this.retryable = false;
    this.publish();
  }

  async submit(): Promise<void> {
    if (this.disposed || this.submitting || !this.computeCanSubmit()) return;
    const ifMatch = this.options.getEtag();
    if (ifMatch === null) return;
    const built = buildCloneProjectPayload({ projectId: this.projectId, ifMatch, ...this.trimmed() });
    if (!built.ok) return;
    // Identity is (body, source ETag): the server hashes If-Match too, so a new ETag needs a new intent.
    const key = JSON.stringify({ body: built.payload.body, ifMatch });
    if (this.intent === null || this.intent.key !== key) this.intent = { id: this.newIntentId(), key };
    const intentId = this.intent.id;
    const seq = ++this.seq;
    this.submitting = true;
    this.message = null;
    this.retryable = false;
    this.serverErrors = {};
    this.publish();
    this.options.onSubmittingChange?.(true);
    let cloned: ProjectDto | null = null;
    let stale = false;
    let notFound = false;
    let message: string | null = null;
    let fieldErrors: Record<string, string> = {};
    let retryable = false;
    try {
      const frame = await this.api.shared.cloneProject(built.payload, { intentId });
      if (this.disposed || seq !== this.seq) return;
      if ("error" in frame) {
        const { statusCode } = frame;
        const code = frame.error.code;
        if ((statusCode === 409 && code === "PRECONDITION_FAILED_STALE") || statusCode === 428) {
          stale = true;
          this.staleEtag = ifMatch;
          message = msg.stale;
        } else if (statusCode === 409 && code === "PROJECT_CODE_CONFLICT") fieldErrors = { newCode: msg.codeConflict };
        else if (statusCode === 422 && code === "VALIDATION_FAILED") {
          ({ fieldErrors, message } = mapValidation(frame.error.fieldErrors));
        } else if (statusCode === 403) message = msg.cloneForbidden;
        else if (statusCode === 404) {
          notFound = true;
          message = msg.notFound;
        } else if (statusCode >= 500 || code === "OFFLINE" || code === "DEADLINE_EXCEEDED" || frame.error.retryable === true) {
          message = msg.retryable;
          retryable = true;
        } else message = msg.failed;
        // A 4xx verdict ends the intent; 5xx and transport failures retry under it.
        if (!retryable) this.intent = null;
      } else {
        cloned = frame.result;
      }
    } catch {
      message = msg.retryable;
      retryable = true;
    }
    if (this.disposed || seq !== this.seq) return;
    this.submitting = false;
    this.options.onSubmittingChange?.(false);
    if (cloned !== null) {
      this.draft = { ...INITIAL };
      this.touched = new Set();
      this.intent = null;
      this.message = null;
      this.publish();
      this.options.onCloned?.(cloned);
      return;
    }
    this.message = message;
    this.serverErrors = fieldErrors;
    this.retryable = retryable;
    this.publish();
    if (notFound) this.options.onNotFound?.();
    else if (stale) this.options.onStale?.();
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
  }

  private trimmed(): ProjectCloneDraft {
    return { ...this.draft, newCode: this.draft.newCode.trim(), newName: this.draft.newName.trim() };
  }

  private clientErrors(): Record<string, string> {
    const out: Record<string, string> = {};
    const { newCode, newName } = this.trimmed();
    if (this.touched.has("newCode") && (newCode.length < 1 || newCode.length > CODE_MAX)) out.newCode = msg.codeRequired;
    if (this.touched.has("newName") && (newName.length < 1 || newName.length > NAME_MAX)) out.newName = msg.nameRequired;
    return out;
  }

  private valid(): boolean {
    const { newCode, newName } = this.trimmed();
    return newCode.length >= 1 && newCode.length <= CODE_MAX && newName.length >= 1 && newName.length <= NAME_MAX;
  }

  private computeCanSubmit(): boolean {
    const etag = this.options.getEtag();
    return !this.submitting && etag !== null && etag !== this.staleEtag && this.gate() && this.valid();
  }

  private snapshot(): ProjectCloneState {
    return {
      draft: this.draft,
      fieldErrors: { ...this.serverErrors, ...this.clientErrors() },
      submitting: this.submitting,
      canSubmit: this.computeCanSubmit(),
      message: this.message,
      retryable: this.retryable,
    };
  }

  private publish(): void {
    this.state = this.snapshot();
    for (const l of [...this.listeners]) l();
  }
}

/** Maps `/body/newCode` and `/body/newName` pointers to that field; anything else is a form-level message. */
function mapValidation(errors: unknown): { fieldErrors: Record<string, string>; message: string | null } {
  const fieldErrors: Record<string, string> = {};
  let general = false;
  const items = Array.isArray(errors) ? errors : [];
  for (const item of items) {
    const { path } = (typeof item === "object" && item !== null ? item : {}) as { path?: unknown };
    const field = typeof path === "string" ? BODY_PATH.exec(path)?.[1] : undefined;
    if (field !== undefined) fieldErrors[field] ??= msg.invalidField;
    else general = true;
  }
  return { fieldErrors, message: general || items.length === 0 ? msg.validationFailed : null };
}
