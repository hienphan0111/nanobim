import type { BridgeApi } from "@mach-bim/desktop-preload";
import { BOARD_STATUS_ORDER, buildBoardColumnQuery, type BoardStatus, type IssueFilters, type IssueView } from "@mach-bim/issue-core";
import { KeysetListController, type KeysetFrame, type KeysetListState } from "../keyset-list.js";
import type { IssueItem, IssueListPayload } from "./issue-list-controller.js";

export const BOARD_PAGE_SIZE = 20;

export type IssueBoardApi = {
  shared: Pick<BridgeApi["shared"], "listIssues">;
  assets?: Partial<Pick<BridgeApi["assets"], "getViewpointImage" | "getIssueEvidenceImage">>;
};

export interface BoardColumnState extends KeysetListState<IssueItem> {
  status: BoardStatus;
}

export interface IssueBoardState {
  columns: readonly BoardColumnState[];
}

type ColumnQuery = IssueListPayload["query"] | null;

/**
 * One keyset list per status column, all built from the same view and filters as the list.
 * Each column reloads and pages on its own; stale replies are dropped per column by its epoch.
 */
export class IssueBoardController {
  private readonly lists = new Map<BoardStatus, KeysetListController<IssueItem, IssueListPayload>>();
  private readonly queries = new Map<BoardStatus, ColumnQuery>();
  private readonly listeners = new Set<() => void>();
  private state: IssueBoardState;
  private disposed = false;

  constructor(
    private readonly api: IssueBoardApi,
    private readonly projectId: string,
    private readonly userId: string | null,
  ) {
    for (const status of BOARD_STATUS_ORDER) {
      this.queries.set(status, null);
      const list = new KeysetListController<IssueItem, IssueListPayload>(
        async (payload): Promise<KeysetFrame<IssueItem>> => {
          const frame = await api.shared.listIssues(payload);
          if ("error" in frame) return frame;
          return {
            result: {
              items: frame.result.items.filter((i) => i.projectId === this.projectId && i.status === status),
              nextCursor: frame.result.nextCursor,
            },
          };
        },
        (cursor) => {
          const query = this.queries.get(status) ?? {};
          return { path: { projectId: this.projectId }, query: cursor === null ? query : { ...query, cursor } };
        },
      );
      list.subscribe(() => this.publish());
      this.lists.set(status, list);
    }
    this.state = this.snapshot();
  }

  getState = (): IssueBoardState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** (Re)loads every column for the given view and filters. A column the filters exclude sends nothing. */
  load(view: IssueView, filters: IssueFilters): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const jobs: Promise<void>[] = [];
    for (const status of BOARD_STATUS_ORDER) {
      const list = this.lists.get(status)!;
      const built = buildBoardColumnQuery(filters, view, status, { userId: this.userId });
      if (!built.ok || "empty" in built) {
        this.queries.set(status, null);
        list.clear();
        continue;
      }
      this.queries.set(status, { ...built.query, limit: BOARD_PAGE_SIZE });
      jobs.push(list.reload());
    }
    this.publish();
    return Promise.all(jobs).then(() => undefined);
  }

  /** Requests only that column's next cursor. */
  loadMore(status: BoardStatus): Promise<void> {
    if (this.queries.get(status) === null) return Promise.resolve();
    return this.lists.get(status)?.loadMore() ?? Promise.resolve();
  }

  dispose(): void {
    this.disposed = true;
    for (const list of this.lists.values()) list.dispose();
    this.listeners.clear();
  }

  private snapshot(): IssueBoardState {
    return { columns: BOARD_STATUS_ORDER.map((status) => ({ status, ...this.lists.get(status)!.getState() })) };
  }

  private publish(): void {
    if (this.disposed) return;
    this.state = this.snapshot();
    for (const l of this.listeners) l();
  }
}

export type ThumbnailState = { kind: "loading" } | { kind: "ready"; url: string } | { kind: "none" };

type ThumbSource = Pick<IssueItem, "id" | "projectId" | "viewpointId" | "attachmentRevisionIds">;

/**
 * Lazy card thumbnails. Only cards reported visible are requested; a card that leaves the viewport
 * for long (the component's grace timer) is released, and dispose() drops everything and late replies.
 */
export class BoardThumbnails {
  private readonly states = new Map<string, ThumbnailState>();
  private readonly generations = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  private snapshotValue: ReadonlyMap<string, ThumbnailState> = new Map();
  private disposed = false;

  constructor(private readonly api: IssueBoardApi) {}

  getState = (): ReadonlyMap<string, ThumbnailState> => this.snapshotValue;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Starts loading for a visible card; no-op when already loading/loaded or the issue has no image. */
  request(issue: ThumbSource): void {
    if (this.disposed || this.states.has(issue.id)) return;
    const evidenceId = issue.attachmentRevisionIds[0];
    const getViewpoint = this.api.assets?.getViewpointImage;
    const getEvidence = this.api.assets?.getIssueEvidenceImage;
    let fetchUrl: (() => Promise<string | null>) | null = null;
    if (issue.viewpointId !== undefined && getViewpoint !== undefined) {
      const viewpointId = issue.viewpointId;
      fetchUrl = async () => {
        const frame = await getViewpoint({ projectId: issue.projectId, viewpointId });
        return "error" in frame ? null : frame.result.imageUrl;
      };
    } else if (issue.viewpointId === undefined && evidenceId !== undefined && getEvidence !== undefined) {
      fetchUrl = async () => {
        const frame = await getEvidence({ projectId: issue.projectId, issueId: issue.id, sourceRevisionId: evidenceId });
        return "error" in frame ? null : frame.result.imageUrl;
      };
    }
    if (fetchUrl === null) return;
    const gen = (this.generations.get(issue.id) ?? 0) + 1;
    this.generations.set(issue.id, gen);
    this.set(issue.id, { kind: "loading" });
    void fetchUrl().then(
      (url) => this.settle(issue.id, gen, url === null ? { kind: "none" } : { kind: "ready", url }),
      () => this.settle(issue.id, gen, { kind: "none" }),
    );
  }

  /** Frees the thumbnail of a card that left the viewport; a reply still in flight is dropped. */
  release(issueId: string): void {
    if (this.disposed || !this.states.has(issueId)) return;
    this.generations.set(issueId, (this.generations.get(issueId) ?? 0) + 1);
    this.states.delete(issueId);
    this.publish();
  }

  dispose(): void {
    this.disposed = true;
    this.states.clear();
    this.generations.clear();
    this.listeners.clear();
  }

  private settle(id: string, gen: number, next: ThumbnailState): void {
    if (this.disposed || this.generations.get(id) !== gen) return;
    this.set(id, next);
  }

  private set(id: string, next: ThumbnailState): void {
    this.states.set(id, next);
    this.publish();
  }

  private publish(): void {
    this.snapshotValue = new Map(this.states);
    for (const l of [...this.listeners]) l();
  }
}
