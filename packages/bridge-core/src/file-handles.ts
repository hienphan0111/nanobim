import { randomUUID } from "node:crypto";
import { basename, win32 } from "node:path";

export const DEFAULT_FILE_HANDLE_TTL_MS = 5 * 60_000;

export type FileHandleErrorCode =
  | "HANDLE_EXPIRED"
  | "HANDLE_UNKNOWN"
  | "HANDLE_SESSION_MISMATCH"
  | "HANDLE_SCOPE_MISMATCH"
  | "HANDLE_GRANT_ALREADY_BOUND"
  | "HANDLE_GRANT_MISSING";

export class FileHandleError extends Error {
  constructor(
    readonly code: FileHandleErrorCode,
    message: string = code,
  ) {
    super(message);
    this.name = "FileHandleError";
  }
}

export interface FileHandleInfo {
  handleId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  expiresAt: number;
}

export interface FileHandleRegistration {
  absolutePath: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  rendererSessionId: string;
  ttlMs?: number;
}

export interface FileHandleGrant {
  projectId: string;
  revisionId: string;
}

interface Entry {
  absolutePath: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  rendererSessionId: string;
  expiresAt: number;
  grant?: FileHandleGrant;
}

const baseName = (name: string): string => win32.basename(basename(name));

/** Short-lived, session-scoped handles for files chosen in main; the renderer never sees the path. */
export class FileHandleRegistry {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly newId: () => string = randomUUID,
  ) {}

  register(input: FileHandleRegistration): FileHandleInfo {
    const ttlMs = input.ttlMs ?? DEFAULT_FILE_HANDLE_TTL_MS;
    const expiresAt = this.now() + ttlMs;
    // Non-finite deadlines can bypass both lookup expiry and sweeping.
    if (!Number.isFinite(ttlMs) || !Number.isFinite(expiresAt)) {
      throw new RangeError("File handle TTL and expiry must be finite");
    }
    const handleId = this.newId();
    this.entries.set(handleId, {
      absolutePath: input.absolutePath,
      filename: baseName(input.filename),
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
      rendererSessionId: input.rendererSessionId,
      expiresAt,
    });
    return {
      handleId,
      filename: baseName(input.filename),
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
      expiresAt,
    };
  }

  /** The absolute path, only for the owning session and before expiry. */
  resolve(handleId: string, rendererSessionId: string): string {
    return this.lookup(handleId, rendererSessionId).absolutePath;
  }

  /** Handle metadata plus the absolute path, only for the owning session and before expiry. */
  describe(handleId: string, rendererSessionId: string): FileHandleInfo & { absolutePath: string } {
    const entry = this.lookup(handleId, rendererSessionId);
    return {
      handleId,
      filename: entry.filename,
      mimeType: entry.mimeType,
      sizeBytes: entry.sizeBytes,
      expiresAt: entry.expiresAt,
      absolutePath: entry.absolutePath,
    };
  }

  /** Drops one handle; unknown ids are ignored. */
  revoke(handleId: string): void {
    this.entries.delete(handleId);
  }

  /** Binds the upload scope once; a second bind is rejected. */
  bindGrant(handleId: string, grant: FileHandleGrant): void {
    const entry = this.require(handleId);
    if (entry.grant) throw new FileHandleError("HANDLE_GRANT_ALREADY_BOUND");
    entry.grant = { projectId: grant.projectId, revisionId: grant.revisionId };
  }

  resolveForUpload(handleId: string, rendererSessionId: string, scope: FileHandleGrant): string {
    const entry = this.lookup(handleId, rendererSessionId);
    if (!entry.grant) throw new FileHandleError("HANDLE_GRANT_MISSING");
    if (entry.grant.projectId !== scope.projectId || entry.grant.revisionId !== scope.revisionId) {
      throw new FileHandleError("HANDLE_SCOPE_MISMATCH");
    }
    return entry.absolutePath;
  }

  revokeSession(rendererSessionId: string): void {
    for (const [id, entry] of this.entries) {
      if (entry.rendererSessionId === rendererSessionId) this.entries.delete(id);
    }
  }

  /**
   * Removes expired handles. The library runs no timer: the host must call this on a schedule.
   */
  sweep(): void {
    const now = this.now();
    for (const [id, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(id);
    }
  }

  private require(handleId: string): Entry {
    const entry = this.entries.get(handleId);
    if (!entry) throw new FileHandleError("HANDLE_UNKNOWN");
    return entry;
  }

  private lookup(handleId: string, rendererSessionId: string): Entry {
    const entry = this.require(handleId);
    if (entry.rendererSessionId !== rendererSessionId) throw new FileHandleError("HANDLE_SESSION_MISMATCH");
    if (entry.expiresAt <= this.now()) throw new FileHandleError("HANDLE_EXPIRED");
    return entry;
  }
}
