import type { BridgeApi } from "@mach-bim/desktop-preload";
import { SourceUploadController, isUploadActive, type SourceUploadApi, type SourceUploadState, type UploadedAsset } from "./source-upload-controller.js";
import type { DocumentDto } from "./document-detail-controller.js";

export type DocumentRevisionApi = SourceUploadApi & { shared: Pick<BridgeApi["shared"], "createDocumentRevision"> };

/** The slice of the detail controller a revision needs. */
export interface RevisionDetail {
  getState(): { document: DocumentDto | null; etag: string | null };
  reload(): Promise<void>;
}

export interface DocumentRevisionValues {
  revisionLabel: string;
  /** `YYYY-MM-DD` from a date input, or "" for none. */
  effectiveDate: string;
}

export interface DocumentRevisionState {
  values: DocumentRevisionValues;
  /** Field error code per JSON-pointer path ("/revisionLabel", "/effectiveDate"). */
  fieldErrors: Readonly<Record<string, string>>;
  upload: SourceUploadState;
  creating: boolean;
  /** The document changed under us and is being reloaded. */
  stale: boolean;
  error: { code: string; backendCode?: string } | null;
  /** True while the file is uploaded and READY but the revision is not created yet. */
  uploaded: boolean;
  created: boolean;
}

/**
 * New-revision form logic: runs the source upload, then `shared.createDocumentRevision` with the
 * ETag captured from the last getDocument. After a stale 409 / 428 the uploaded asset is kept and
 * the document reloaded, so a resubmit uses the fresh ETag without uploading again.
 */
export class DocumentRevisionController {
  readonly upload: SourceUploadController;
  private readonly listeners = new Set<() => void>();
  private values: DocumentRevisionValues = { revisionLabel: "", effectiveDate: "" };
  private fieldErrors: Readonly<Record<string, string>> = {};
  private creating = false;
  private stale = false;
  private created = false;
  private error: DocumentRevisionState["error"] = null;
  private pending: UploadedAsset | null = null;
  /** ETag and document seen when the user pressed submit. */
  private captured: { etag: string; document: DocumentDto } | null = null;
  private intent: { id: string; key: string } | null = null;
  private disposed = false;
  private state: DocumentRevisionState;
  private readonly newIntentId: () => string;
  private readonly canSubmit: () => boolean;

  constructor(
    private readonly api: DocumentRevisionApi,
    private readonly detail: RevisionDetail,
    private readonly projectId: string,
    private readonly onRevised: () => void,
    options: { newIntentId?: () => string; canSubmit?: () => boolean } = {},
  ) {
    this.newIntentId = options.newIntentId ?? (() => globalThis.crypto.randomUUID());
    this.canSubmit = options.canSubmit ?? (() => true);
    this.upload = new SourceUploadController(api, projectId, options.newIntentId ? { newIntentId: options.newIntentId } : {});
    this.state = this.snapshot();
    this.upload.subscribe(() => this.onUpload());
  }

  getState = (): DocumentRevisionState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  setField<K extends keyof DocumentRevisionValues>(key: K, value: DocumentRevisionValues[K]): void {
    if (this.disposed || this.busy()) return;
    this.values = { ...this.values, [key]: value };
    const { [`/${key}`]: _cleared, ...rest } = this.fieldErrors;
    this.fieldErrors = rest;
    this.publish();
  }

  submit(): void {
    if (!this.prepareSubmit()) return;
    if (this.pending !== null) void this.create(this.pending);
    else this.upload.start();
  }

  private prepareSubmit(): boolean {
    if (this.disposed || this.busy() || !this.canSubmit()) return false;
    const { etag, document } = this.detail.getState();
    if (etag === null || document === null) return false;
    const fieldErrors: Record<string, string> = {};
    if (this.values.revisionLabel.trim() === "") fieldErrors["/revisionLabel"] = "REQUIRED";
    this.fieldErrors = fieldErrors;
    this.error = null;
    this.stale = false;
    this.created = false;
    if (Object.keys(fieldErrors).length > 0) {
      this.publish();
      return false;
    }
    this.captured = { etag, document };
    this.publish();
    return true;
  }

  retryUpload(): void {
    if (this.upload.getState().error?.code !== "UPLOAD_TRANSPORT_FAILED" || !this.prepareSubmit()) return;
    this.upload.retryUpload();
  }

  cancel(): void {
    this.upload.cancel();
  }

  notifySourceReady(sourceRevisionId: string): void {
    this.upload.notifySourceReady(sourceRevisionId);
  }

  dispose(): void {
    this.disposed = true;
    this.upload.dispose();
    this.listeners.clear();
  }

  private busy(): boolean {
    return this.creating || isUploadActive(this.upload.getState().step);
  }

  private onUpload(): void {
    if (this.disposed) return;
    const { step, asset, error } = this.upload.getState();
    if (step === "ready" && asset) {
      this.pending = asset;
      this.publish();
      void this.create(asset);
      return;
    }
    if (step === "failed" && error) {
      this.error = { code: error.code, ...(error.backendCode ? { backendCode: error.backendCode } : {}) };
    }
    if (step !== "ready") this.pending = null;
    this.publish();
  }

  private async create(asset: UploadedAsset): Promise<void> {
    const captured = this.captured;
    if (this.disposed || captured === null || this.creating || !this.canSubmit()) return;
    const effectiveDate = this.values.effectiveDate;
    const body = {
      documentId: captured.document.id,
      assetId: asset.assetId,
      revisionLabel: this.values.revisionLabel.trim(),
      ownerId: captured.document.ownerId,
      sha256: asset.sha256,
      uploadId: asset.uploadId,
      ...(effectiveDate !== "" ? { effectiveDate } : {}),
    };
    // Same body and ETag => same intent, so a retry after a lost reply is deduped by the server.
    const key = JSON.stringify({ body, etag: captured.etag });
    if (this.intent === null || this.intent.key !== key) this.intent = { id: this.newIntentId(), key };
    this.creating = true;
    this.error = null;
    this.publish();
    let error: DocumentRevisionState["error"] = null;
    let fieldErrors: Record<string, string> = {};
    let done = false;
    let stale = false;
    try {
      const frame = await this.api.shared.createDocumentRevision(
        { path: { projectId: this.projectId }, header: { "If-Match": captured.etag }, body },
        { intentId: this.intent.id },
      );
      if ("error" in frame) {
        const e = frame.error;
        const details = (typeof e.details === "object" && e.details !== null ? e.details : {}) as { state?: unknown };
        if ((frame.statusCode === 409 && e.code === "PRECONDITION_FAILED_STALE") || frame.statusCode === 428) {
          stale = true;
        } else if (frame.statusCode === 409 && e.code === "DOCUMENT_REVISION_LABEL_CONFLICT") {
          fieldErrors = { "/revisionLabel": "DOCUMENT_REVISION_LABEL_CONFLICT" };
        } else if (frame.statusCode === 409 && e.code === "SOURCE_NOT_READY" && details.state === "REJECTED") {
          error = { code: "SOURCE_REJECTED" };
          this.pending = null;
        } else if (frame.statusCode === 422) {
          fieldErrors = fieldErrorsOf(e.fieldErrors);
          if (Object.keys(fieldErrors).length === 0) error = { code: e.code };
        } else {
          error = { code: e.code };
        }
        // A 4xx verdict ends the intent; 5xx may be retried under it.
        if (frame.statusCode < 500) this.intent = null;
      } else {
        done = true;
        this.intent = null;
      }
    } catch {
      error = { code: "REQUEST_FAILED" };
    }
    if (this.disposed) return;
    // Keep submission locked until the follow-up read replaces the old ETag.
    this.creating = done || stale;
    this.error = error;
    this.fieldErrors = fieldErrors;
    this.stale = stale;
    this.created = done;
    if (done) {
      this.pending = null;
      this.values = { revisionLabel: "", effectiveDate: "" };
    }
    this.publish();
    if (done || stale) {
      await this.detail.reload();
      if (this.disposed) return;
      this.creating = false;
      this.stale = false;
      this.publish();
    }
    if (done) this.onRevised();
  }

  private snapshot(): DocumentRevisionState {
    return {
      values: this.values,
      fieldErrors: this.fieldErrors,
      upload: this.upload.getState(),
      creating: this.creating,
      stale: this.stale,
      error: this.error,
      uploaded: this.pending !== null,
      created: this.created,
    };
  }

  private publish(): void {
    this.state = this.snapshot();
    for (const l of [...this.listeners]) l();
  }
}

const FORM_FIELDS: ReadonlySet<string> = new Set(["/revisionLabel", "/effectiveDate"]);

/** Maps the error frame's `fieldErrors` onto the form; a path with no input is dropped. */
function fieldErrorsOf(errors: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!Array.isArray(errors)) return out;
  for (const item of errors) {
    if (typeof item !== "object" || item === null) continue;
    const { path, code } = item as { path?: unknown; code?: unknown };
    if (typeof path === "string" && FORM_FIELDS.has(path)) out[path] ??= typeof code === "string" ? code : "INVALID";
  }
  return out;
}
