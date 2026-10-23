import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";

export type DocumentDto = BridgeResult<"shared.getDocument">;
export type DocumentDetailApi = { shared: Pick<BridgeApi["shared"], "getDocument"> };

export interface DocumentDetailState {
  status: "idle" | "loading" | "ready" | "error";
  document: DocumentDto | null;
  /** Opaque ETag of the last successful read, byte for byte; null when the frame had none. */
  etag: string | null;
  error: string | null;
}

/**
 * One document's read-only detail. Late replies (older epoch or after dispose) are dropped.
 */
export class DocumentDetailController {
  private state: DocumentDetailState = { status: "idle", document: null, etag: null, error: null };
  private readonly listeners = new Set<() => void>();
  private epoch = 0;
  private disposed = false;

  constructor(
    private readonly api: DocumentDetailApi,
    private readonly projectId: string,
    private readonly documentId: string,
  ) {}

  getState = (): DocumentDetailState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /**
   * `keep` re-reads without blanking the shown document, so a form built on it survives the
   * reload (the ETag is replaced only by the reply).
   */
  async load(keep = false): Promise<void> {
    if (this.disposed) return;
    const epoch = ++this.epoch;
    if (!keep || this.state.document === null) this.set({ status: "loading", document: null, etag: null, error: null });
    let next: DocumentDetailState;
    try {
      const frame = await this.api.shared.getDocument({
        path: { projectId: this.projectId, documentId: this.documentId },
      });
      if ("error" in frame) {
        next = { status: "error", document: null, etag: null, error: frame.error.code };
      } else if (frame.result.id !== this.documentId || frame.result.projectId !== this.projectId) {
        next = { status: "error", document: null, etag: null, error: "INVALID_RESPONSE" };
      } else {
        next = { status: "ready", document: frame.result, etag: frame.etag ?? null, error: null };
      }
    } catch (e) {
      const code = typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : "REQUEST_FAILED";
      next = { status: "error", document: null, etag: null, error: code };
    }
    if (this.disposed || epoch !== this.epoch) return;
    this.set(next);
  }

  /** Re-reads the document while keeping the current one shown. */
  reload(): Promise<void> {
    return this.load(true);
  }

  dispose(): void {
    this.disposed = true;
    this.epoch++;
    this.listeners.clear();
  }

  private set(next: DocumentDetailState): void {
    this.state = next;
    for (const l of this.listeners) l();
  }
}
