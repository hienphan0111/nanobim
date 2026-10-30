import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { KeysetListController, type KeysetFrame, type KeysetListState } from "../keyset-list.js";

export type ReferenceItem = BridgeResult<"shared.listReferences">["items"][number];
export type ProjectReferencesApi = {
  shared: Pick<BridgeApi["shared"], "listReferences" | "createReference" | "approveReference" | "archiveReference" | "listDocuments" | "listMembers">;
};

export const REFERENCE_PAGE_SIZE = 50;
export const MAX_SEARCH_LENGTH = 200;

/** `project-reference.json` `state` values, sent verbatim as the `status` filter. */
export const REFERENCE_STATES = ["DRAFT", "IN_REVIEW", "APPROVED_ACTIVE", "SUPERSEDED", "ARCHIVED"] as const;

export interface ProjectReferencesPayload {
  path: { projectId: string };
  query: NonNullable<Parameters<BridgeApi["shared"]["listReferences"]>[0]["query"]>;
}

export interface ProjectReferencesState {
  q: string;
  /** Empty string means "all" (the param is omitted). */
  status: string;
  /** True when the search text exceeds MAX_SEARCH_LENGTH; no request is sent while it is set. */
  searchTooLong: boolean;
  /** Status announcement that survives list reloads; cleared on the next filter or search change. */
  notice: string | null;
  list: KeysetListState<ReferenceItem>;
}

/**
 * Reference list for one project. Create a new controller when the project changes:
 * disposing the old one discards its late responses, and items whose projectId
 * differs are dropped as a second guard.
 */
export class ProjectReferencesController {
  private q = "";
  private status = "";
  private searchTooLong = false;
  private notice: string | null = null;
  private readonly list: KeysetListController<ReferenceItem, ProjectReferencesPayload>;
  private readonly listeners = new Set<() => void>();
  private state: ProjectReferencesState;
  private disposed = false;

  constructor(api: ProjectReferencesApi, private readonly projectId: string) {
    this.list = new KeysetListController<ReferenceItem, ProjectReferencesPayload>(
      async (payload): Promise<KeysetFrame<ReferenceItem>> => {
        const frame = await api.shared.listReferences(payload);
        if ("error" in frame) return frame;
        return {
          result: {
            items: frame.result.items.filter((r) => r.projectId === this.projectId),
            nextCursor: frame.result.nextCursor,
          },
        };
      },
      (cursor) => {
        const query: ProjectReferencesPayload["query"] = { limit: REFERENCE_PAGE_SIZE };
        if (this.q !== "") query.q = this.q;
        if (this.status !== "") query.status = this.status;
        if (cursor !== null) query.cursor = cursor;
        return { path: { projectId: this.projectId }, query };
      },
    );
    this.state = this.snapshot();
    this.list.subscribe(() => this.publish());
  }

  getState = (): ProjectReferencesState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  load(): Promise<void> {
    return this.apply();
  }

  /** Explicit recovery after a rejected cursor (422); restarts without a cursor. */
  reload(notice?: string): Promise<void> {
    if (notice !== undefined) this.notice = notice;
    return this.apply();
  }

  setSearch(q: string): Promise<void> {
    this.q = q.trim();
    this.notice = null;
    return this.apply();
  }

  /** "" selects all states. */
  setStatus(status: string): Promise<void> {
    this.status = status;
    this.notice = null;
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

  private snapshot(): ProjectReferencesState {
    return { q: this.q, status: this.status, searchTooLong: this.searchTooLong, notice: this.notice, list: this.list.getState() };
  }

  private publish(): void {
    this.state = this.snapshot();
    for (const l of this.listeners) l();
  }
}
