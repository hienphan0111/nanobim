import type { BridgeApi } from "@mach-bim/desktop-preload";
import { documentDownloadMessages as m } from "./document-download-messages.js";

export type DocumentDownloadApi = { assets: Pick<BridgeApi["assets"], "export"> };

export interface DocumentDownloadState {
  status: "idle" | "saving" | "saved" | "cancelled" | "inProgress" | "error";
  error: string | null;
}

/**
 * Sends only ids to assets.export; main owns the grant, save dialog and checksum check.
 * One export in flight; errors are shown, never retried automatically.
 */
export class DocumentDownloadController {
  private state: DocumentDownloadState = { status: "idle", error: null };
  private readonly listeners = new Set<() => void>();
  private disposed = false;

  constructor(
    private readonly api: DocumentDownloadApi,
    private readonly projectId: string,
    private readonly sourceRevisionId: string,
    /** Offline gate: false makes download() a no-op that sends nothing. */
    private readonly canSubmit: () => boolean = () => true,
  ) {}

  getState = (): DocumentDownloadState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  async download(): Promise<void> {
    if (this.disposed || this.state.status === "saving" || !this.canSubmit()) return;
    this.set({ status: "saving", error: null });
    let next: DocumentDownloadState;
    try {
      const frame = await this.api.assets.export({
        projectId: this.projectId,
        assetRevisionId: this.sourceRevisionId,
      });
      if ("error" in frame) {
        const { code } = frame.error;
        if (frame.statusCode === 409 && code === "EXPORT_IN_PROGRESS") {
          next = { status: "inProgress", error: null };
        } else if (frame.statusCode === 429 && code === "IPC_LIMIT_EXCEEDED") {
          next = { status: "error", error: m.anotherExport };
        } else {
          next = { status: "error", error: code };
        }
      } else if (frame.result.cancelled) {
        next = { status: "cancelled", error: null };
      } else if (frame.result.saved) {
        next = { status: "saved", error: null };
      } else {
        next = { status: "error", error: "INVALID_RESPONSE" };
      }
    } catch (e) {
      const code = typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : "REQUEST_FAILED";
      next = { status: "error", error: code };
    }
    if (this.disposed) return;
    this.set(next);
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
  }

  private set(next: DocumentDownloadState): void {
    this.state = next;
    for (const l of this.listeners) l();
  }
}
