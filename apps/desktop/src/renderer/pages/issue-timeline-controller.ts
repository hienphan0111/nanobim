import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";

export type IssueActivityEntry = BridgeResult<"shared.listIssueActivity">["items"][number];
export type IssueTimelineApi = {
  shared: Pick<BridgeApi["shared"], "listIssueActivity">;
};
export type IssueEvidenceApi = { assets: Pick<BridgeApi["assets"], "getIssueEvidenceImage"> };

export const TIMELINE_PAGE_SIZE = 50;
/** At most this many thumbnails stay loaded per detail; the oldest are released first. */
export const MAX_LOADED_THUMBNAILS = 50;

export interface IssueTimelineState {
  entries: readonly IssueActivityEntry[];
  status: "loading" | "ready" | "error";
  nextCursor: string | null;
  loadingMore: boolean;
  moreFailed: boolean;
}

/**
 * Timeline of one issue, oldest first, keyset paged. A generation guards every reply:
 * a reload, refresh or dispose drops anything still in flight.
 */
export class IssueTimelineController {
  private state: IssueTimelineState = { entries: [], status: "loading", nextCursor: null, loadingMore: false, moreFailed: false };
  private readonly listeners = new Set<() => void>();
  private generation = 0;
  private disposed = false;

  constructor(
    private readonly api: IssueTimelineApi,
    private readonly projectId: string,
    private readonly issueId: string,
  ) {}

  getState = (): IssueTimelineState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private async fetch(cursor: string | null): Promise<{ items: IssueActivityEntry[]; next: string | null } | null> {
    try {
      const frame = await this.api.shared.listIssueActivity({
        path: { projectId: this.projectId, issueId: this.issueId },
        query: cursor === null ? { limit: TIMELINE_PAGE_SIZE } : { limit: TIMELINE_PAGE_SIZE, cursor },
      });
      if ("error" in frame) return null;
      return { items: frame.result.items, next: frame.result.nextCursor };
    } catch {
      return null;
    }
  }

  async load(): Promise<void> {
    const gen = ++this.generation;
    this.set({ entries: [], status: "loading", nextCursor: null, loadingMore: false, moreFailed: false });
    const page = await this.fetch(null);
    if (gen !== this.generation || this.disposed) return;
    this.set(page === null
      ? { ...this.state, status: "error" }
      : { entries: page.items, status: "ready", nextCursor: page.next, loadingMore: false, moreFailed: false });
  }

  async loadMore(): Promise<void> {
    const cursor = this.state.nextCursor;
    if (this.disposed || cursor === null || this.state.loadingMore) return;
    const gen = this.generation;
    this.set({ ...this.state, loadingMore: true, moreFailed: false });
    const page = await this.fetch(cursor);
    if (gen !== this.generation || this.disposed) return;
    if (page === null) {
      this.set({ ...this.state, loadingMore: false, moreFailed: true });
      return;
    }
    const known = new Set(this.state.entries.map((e) => e.id));
    this.set({
      ...this.state,
      entries: [...this.state.entries, ...page.items.filter((e) => !known.has(e.id))],
      nextCursor: page.next,
      loadingMore: false,
    });
  }

  /** Appends an entry right away (a comment just created); a later refresh() replaces it by the server's. */
  append(entry: IssueActivityEntry): void {
    if (this.disposed || this.state.entries.some((e) => e.id === entry.id)) return;
    this.set({ ...this.state, entries: [...this.state.entries, entry] });
  }

  /** Re-reads from the start, keeping the entries on screen until the reply arrives. */
  async refresh(): Promise<void> {
    if (this.disposed) return;
    const gen = ++this.generation;
    const wanted = this.state.entries.length;
    const items: IssueActivityEntry[] = [];
    let cursor: string | null = null;
    do {
      const page = await this.fetch(cursor);
      if (gen !== this.generation || this.disposed) return;
      if (page === null) {
        // This refresh superseded any load or loadMore in flight: settle their flags so the UI is not stuck.
        this.set({ ...this.state, status: this.state.status === "loading" ? "error" : this.state.status, loadingMore: false });
        return;
      }
      items.push(...page.items);
      cursor = page.next;
    } while (cursor !== null && items.length < wanted);
    this.set({ entries: items, status: "ready", nextCursor: cursor, loadingMore: false, moreFailed: false });
  }

  dispose(): void {
    this.disposed = true;
    this.generation++;
    this.listeners.clear();
  }

  private set(next: IssueTimelineState): void {
    this.state = next;
    for (const l of [...this.listeners]) l();
  }
}

export type ThumbState = { kind: "loading" } | { kind: "ready"; url: string } | { kind: "error" };

/**
 * Lazy evidence thumbnails of one issue. Only handle URLs are kept; past MAX_LOADED_THUMBNAILS
 * the oldest loaded ones are released (back to "not loaded", reloaded when visible again).
 */
export class IssueEvidenceController {
  private thumbs = new Map<string, ThumbState>();
  private readonly order: string[] = [];
  private readonly listeners = new Set<() => void>();
  private version = 0;
  private generation = 0;
  private disposed = false;

  constructor(
    private readonly api: IssueEvidenceApi,
    private readonly projectId: string,
    private readonly issueId: string,
    private readonly max: number = MAX_LOADED_THUMBNAILS,
  ) {}

  getSnapshot = (): number => this.version;
  get = (id: string): ThumbState | undefined => this.thumbs.get(id);

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  async load(sourceRevisionId: string): Promise<void> {
    const current = this.thumbs.get(sourceRevisionId);
    if (this.disposed || current?.kind === "loading" || current?.kind === "ready") return;
    const gen = this.generation;
    this.thumbs.set(sourceRevisionId, { kind: "loading" });
    this.touch();
    let next: ThumbState;
    try {
      const frame = await this.api.assets.getIssueEvidenceImage({ projectId: this.projectId, issueId: this.issueId, sourceRevisionId });
      next = "error" in frame ? { kind: "error" } : { kind: "ready", url: frame.result.imageUrl };
    } catch {
      next = { kind: "error" };
    }
    if (gen !== this.generation || this.disposed) return;
    this.thumbs.set(sourceRevisionId, next);
    if (next.kind === "ready") {
      this.order.push(sourceRevisionId);
      while (this.order.length > this.max) this.thumbs.delete(this.order.shift()!);
    }
    this.touch();
  }

  retry(id: string): Promise<void> {
    if (this.thumbs.get(id)?.kind === "error") this.thumbs.delete(id);
    return this.load(id);
  }

  /** Releases every handle (dialog or detail closed). */
  dispose(): void {
    this.disposed = true;
    this.generation++;
    this.thumbs = new Map();
    this.order.length = 0;
    this.listeners.clear();
  }

  private touch(): void {
    this.version++;
    for (const l of [...this.listeners]) l();
  }
}
