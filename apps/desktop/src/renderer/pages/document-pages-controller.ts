import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";

export type PageManifest = BridgeResult<"shared.getDocumentPages">;
export type DocumentPageDto = PageManifest["pages"][number];
export type DocumentPagesApi = { shared: Pick<BridgeApi["shared"], "getDocumentPages"> };

/** Rows revealed at first and by each showMore(). */
export const PAGE_CHUNK = 200;

export type DocumentPagesState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "not-ready" }
  | { status: "not-found" }
  | { status: "empty" }
  | { status: "retryable-error" }
  | { status: "ready"; pages: readonly DocumentPageDto[]; visible: number; total: number };

/**
 * Loads the page manifest of one document revision. Only a READY document is requested.
 * Paging is client-side over the single manifest response. Each load carries a token
 * (document id + revision id + counter); a late reply for an older token is dropped.
 */
export class DocumentPagesController {
  private state: DocumentPagesState = { status: "idle" };
  private readonly listeners = new Set<() => void>();
  private counter = 0;
  private token = "";
  private disposed = false;

  constructor(
    private readonly api: DocumentPagesApi,
    private readonly projectId: string,
    private readonly documentId: string,
    private readonly revisionId: string,
    private readonly documentState: string,
  ) {}

  getState = (): DocumentPagesState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  async load(): Promise<void> {
    if (this.disposed) return;
    const token = `${this.documentId}/${this.revisionId}/${++this.counter}`;
    this.token = token;
    if (this.documentState !== "READY") {
      this.set({ status: "not-ready" });
      return;
    }
    this.set({ status: "loading" });
    let next: DocumentPagesState;
    try {
      const frame = await this.api.shared.getDocumentPages({ path: { projectId: this.projectId, revisionId: this.revisionId } });
      if ("error" in frame) {
        if (frame.statusCode === 409 && frame.error.code === "SOURCE_NOT_READY") next = { status: "not-ready" };
        else if (frame.statusCode === 404) next = { status: "not-found" };
        else next = { status: "retryable-error" };
      } else if (frame.result.documentRevisionId !== this.revisionId) {
        return; // stale manifest for another revision
      } else if (frame.result.pages.length === 0) {
        next = { status: "empty" };
      } else {
        const pages = frame.result.pages;
        next = { status: "ready", pages, visible: Math.min(PAGE_CHUNK, pages.length), total: pages.length };
      }
    } catch {
      next = { status: "retryable-error" };
    }
    if (this.disposed || token !== this.token) return;
    this.set(next);
  }

  reload(): Promise<void> {
    return this.load();
  }

  showMore(): void {
    const s = this.state;
    if (this.disposed || s.status !== "ready" || s.visible >= s.total) return;
    this.set({ ...s, visible: Math.min(s.visible + PAGE_CHUNK, s.total) });
  }

  dispose(): void {
    this.disposed = true;
    this.token = "";
    this.listeners.clear();
  }

  private set(next: DocumentPagesState): void {
    this.state = next;
    for (const l of this.listeners) l();
  }
}
