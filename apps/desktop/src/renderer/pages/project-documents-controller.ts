import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { KeysetListController, type KeysetFrame, type KeysetListState } from "../keyset-list.js";

export type DocumentItem = BridgeResult<"shared.listDocuments">["items"][number];
export type ProjectDocumentsApi = { shared: Pick<BridgeApi["shared"], "listDocuments"> };

export const DOCUMENT_PAGE_SIZE = 50;
export const MAX_SEARCH_LENGTH = 200;

export interface ProjectDocumentsPayload {
  path: { projectId: string };
  query: NonNullable<Parameters<BridgeApi["shared"]["listDocuments"]>[0]["query"]>;
}

export interface ProjectDocumentsState {
  q: string;
  /** True when the search text exceeds MAX_SEARCH_LENGTH; no request is sent while it is set. */
  searchTooLong: boolean;
  list: KeysetListState<DocumentItem>;
}

/**
 * Document list for one project. Create a new controller when the project changes:
 * disposing the old one discards its late responses, and items whose projectId
 * differs are dropped as a second guard.
 */
export class ProjectDocumentsController {
  private q = "";
  private searchTooLong = false;
  private readonly list: KeysetListController<DocumentItem, ProjectDocumentsPayload>;
  private readonly listeners = new Set<() => void>();
  private state: ProjectDocumentsState;
  private disposed = false;

  constructor(api: ProjectDocumentsApi, private readonly projectId: string) {
    this.list = new KeysetListController<DocumentItem, ProjectDocumentsPayload>(
      async (payload): Promise<KeysetFrame<DocumentItem>> => {
        const frame = await api.shared.listDocuments(payload);
        if ("error" in frame) return frame;
        return {
          result: {
            items: frame.result.items.filter((d) => d.projectId === this.projectId),
            nextCursor: frame.result.nextCursor,
          },
        };
      },
      (cursor) => {
        const query: ProjectDocumentsPayload["query"] = { limit: DOCUMENT_PAGE_SIZE };
        if (this.q !== "") query.q = this.q;
        if (cursor !== null) query.cursor = cursor;
        return { path: { projectId: this.projectId }, query };
      },
    );
    this.state = this.snapshot();
    this.list.subscribe(() => this.publish());
  }

  getState = (): ProjectDocumentsState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  load(): Promise<void> {
    return this.apply();
  }

  /** Explicit recovery after a rejected cursor (422). */
  reload(): Promise<void> {
    return this.apply();
  }

  setSearch(q: string): Promise<void> {
    this.q = q.trim();
    return this.apply();
  }

  loadMore(): Promise<void> {
    if (this.searchTooLong) return Promise.resolve();
    return this.list.loadMore();
  }

  dispose(): void {
    this.disposed = true;
    this.list.dispose();
    this.listeners.clear();
  }

  private apply(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.searchTooLong = this.q.length > MAX_SEARCH_LENGTH;
    if (this.searchTooLong) {
      this.publish();
      return Promise.resolve();
    }
    return this.list.reload();
  }

  private snapshot(): ProjectDocumentsState {
    return { q: this.q, searchTooLong: this.searchTooLong, list: this.list.getState() };
  }

  private publish(): void {
    this.state = this.snapshot();
    for (const l of this.listeners) l();
  }
}
