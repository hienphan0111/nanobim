import type { BridgeApi } from "@mach-bim/desktop-preload";
import {
  SourceUploadController,
  isUploadActive,
  type SourceUploadApi,
  type SourceUploadState,
  type UploadedAsset,
} from "./source-upload-controller.js";

export type DocumentUploadApi = SourceUploadApi & { shared: Pick<BridgeApi["shared"], "createDocument"> };

export const DOCUMENT_KINDS = ["DRAWING", "PDF", "STATIC_REPORT", "CALCULATION_REPORT"] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

export interface DocumentUploadValues {
  code: string;
  name: string;
  kind: DocumentKind;
}

export interface DocumentUploadError {
  code: string;
  backendCode?: string;
}

export interface DocumentUploadState {
  values: DocumentUploadValues;
  /** Field error code per JSON-pointer path ("/code", "/name", ...). */
  fieldErrors: Readonly<Record<string, string>>;
  upload: SourceUploadState;
  creating: boolean;
  error: DocumentUploadError | null;
  /** True while the file is uploaded and READY but the document is not created yet. */
  uploaded: boolean;
  /** True after the last submit created a document. */
  created: boolean;
}

/**
 * Upload form logic: runs the source upload, then `shared.createDocument` once the source is READY.
 * After a create failure the uploaded asset is kept, so the user can fix the code and submit again
 * without uploading the file twice.
 */
export class DocumentUploadController {
  readonly upload: SourceUploadController;
  private readonly listeners = new Set<() => void>();
  private values: DocumentUploadValues = { code: "", name: "", kind: "DRAWING" };
  private fieldErrors: Readonly<Record<string, string>> = {};
  private creating = false;
  private created = false;
  private error: DocumentUploadError | null = null;
  private pending: UploadedAsset | null = null;
  private intent: { id: string; key: string } | null = null;
  private disposed = false;
  private state: DocumentUploadState;
  private readonly newIntentId: () => string;
  private readonly canSubmit: () => boolean;

  constructor(
    private readonly api: DocumentUploadApi,
    private readonly projectId: string,
    private readonly ownerId: string | null,
    private readonly onCreated: () => void,
    options: { newIntentId?: () => string; canSubmit?: () => boolean } = {},
  ) {
    this.newIntentId = options.newIntentId ?? (() => globalThis.crypto.randomUUID());
    this.canSubmit = options.canSubmit ?? (() => true);
    this.upload = new SourceUploadController(api, projectId, options.newIntentId ? { newIntentId: options.newIntentId } : {});
    this.state = this.snapshot();
    this.upload.subscribe(() => this.onUpload());
  }

  getState = (): DocumentUploadState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  setField<K extends keyof DocumentUploadValues>(key: K, value: DocumentUploadValues[K]): void {
    if (this.busy()) return;
    this.values = { ...this.values, [key]: value };
    const { [`/${key}`]: _cleared, ...rest } = this.fieldErrors;
    this.fieldErrors = rest;
    this.publish();
  }

  submit(): void {
    if (this.disposed || this.busy() || !this.canSubmit()) return;
    const fieldErrors: Record<string, string> = {};
    if (this.values.code.trim() === "") fieldErrors["/code"] = "REQUIRED";
    if (this.values.name.trim() === "") fieldErrors["/name"] = "REQUIRED";
    this.fieldErrors = fieldErrors;
    this.error = null;
    this.created = false;
    if (Object.keys(fieldErrors).length > 0) return this.publish();
    this.publish();
    if (this.pending !== null) void this.create(this.pending);
    else this.upload.start();
  }

  retryUpload(): void {
    if (this.disposed || this.busy() || !this.canSubmit()) return;
    this.error = null;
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
    if (this.ownerId === null) {
      this.error = { code: "NOT_SIGNED_IN" };
      return this.publish();
    }
    const { code, name, kind } = this.values;
    const body = {
      code: code.trim(),
      name: name.trim(),
      kind,
      sourceRevisionId: asset.sourceRevisionId,
      calcRunId: null,
      ownerId: this.ownerId,
    };
    // Same body => same intent, so a retry after a lost reply is deduped by the server.
    const key = JSON.stringify(body);
    if (this.intent === null || this.intent.key !== key) this.intent = { id: this.newIntentId(), key };
    this.creating = true;
    this.error = null;
    this.publish();
    let error: DocumentUploadError | null = null;
    let fieldErrors: Record<string, string> = {};
    let done = false;
    try {
      const frame = await this.api.shared.createDocument(
        { path: { projectId: this.projectId }, body },
        { intentId: this.intent.id },
      );
      if ("error" in frame) {
        const e = frame.error;
        const details = (typeof e.details === "object" && e.details !== null ? e.details : {}) as { state?: unknown };
        if (frame.statusCode === 409 && e.code === "SOURCE_NOT_READY" && details.state === "REJECTED") {
          error = { code: "SOURCE_REJECTED" };
          this.pending = null;
        } else if (frame.statusCode === 409 && e.code === "DOCUMENT_CODE_CONFLICT") {
          fieldErrors = { "/code": "DOCUMENT_CODE_CONFLICT" };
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
    this.creating = false;
    this.error = error;
    this.fieldErrors = fieldErrors;
    this.created = done;
    if (done) {
      this.pending = null;
      this.values = { code: "", name: "", kind: this.values.kind };
    }
    this.publish();
    if (done) this.onCreated();
  }

  private snapshot(): DocumentUploadState {
    return {
      values: this.values,
      fieldErrors: this.fieldErrors,
      upload: this.upload.getState(),
      creating: this.creating,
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

const FORM_FIELDS: ReadonlySet<string> = new Set(["/code", "/name", "/kind"]);

/** Maps the error frame's `fieldErrors` onto the form; a path with no input (e.g. /ownerId) is dropped. */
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
