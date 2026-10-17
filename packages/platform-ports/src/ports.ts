/** Opaque handle to a file chosen by the user; never an absolute path. */
export interface FileHandle {
  readonly id: string;
  readonly name: string;
  readonly sizeBytes: number;
  readonly mimeType?: string;
}

export interface PrincipalSummary {
  readonly userId: string;
  readonly displayName: string;
  readonly capabilities: readonly string[];
}

export type AuthState =
  | { readonly status: "signed-out" }
  | { readonly status: "signed-in"; readonly principal: PrincipalSummary };

/** Never exposes access tokens, refresh tokens or PKCE verifiers. */
export interface AuthPort {
  getState(): Promise<AuthState>;
  signIn(): Promise<AuthState>;
  signOut(): Promise<void>;
}

/** Allowlisted backend operations; no arbitrary URL fetch. */
export type BackendOperation =
  | "project.list"
  | "project.get"
  | "issue.list"
  | "issue.create"
  | "issue.update"
  | "sheet.list"
  | "sheet.get"
  | "model.list";

export interface BackendPort {
  call<TRequest = unknown, TResponse = unknown>(
    operation: BackendOperation,
    request?: TRequest,
  ): Promise<TResponse>;
}

export interface RevitContext {
  readonly projectId?: string;
  readonly viewId?: string;
  readonly selectedElementIds: readonly string[];
}

export interface RevitCaptureResult {
  readonly image: FileHandle;
  readonly context: RevitContext;
}

export interface RevitPort {
  capture(): Promise<RevitCaptureResult>;
  focus(elementIds: readonly string[]): Promise<void>;
  getContext(): Promise<RevitContext>;
}

export interface AssetPort {
  open(options?: { readonly accept?: readonly string[] }): Promise<FileHandle | null>;
  upload(handle: FileHandle): Promise<{ readonly assetId: string }>;
  save(
    content: Uint8Array,
    options: { readonly suggestedName: string; readonly mimeType?: string },
  ): Promise<FileHandle | null>;
}

export interface ClipboardPort {
  readText(): Promise<string>;
  writeText(text: string): Promise<void>;
  readTsv(): Promise<readonly (readonly string[])[]>;
  writeTsv(rows: readonly (readonly string[])[]): Promise<void>;
}

export interface NotificationRequest {
  readonly title: string;
  readonly body?: string;
  readonly severity?: "info" | "warning" | "error";
}

export interface NotificationPort {
  show(notification: NotificationRequest): Promise<void>;
}

export interface DiagnosticsEvent {
  readonly name: string;
  readonly level: "debug" | "info" | "warn" | "error";
  /** Must already be sanitized: no tokens, paths or personal data. */
  readonly attributes?: Readonly<Record<string, string | number | boolean>>;
}

export interface DiagnosticsPort {
  report(event: DiagnosticsEvent): Promise<void>;
}
