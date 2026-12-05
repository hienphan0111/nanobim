import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { buildIssueCountsQuery, buildIssueQuery, toExportQuery, type IssueFilters, type IssueView } from "@mach-bim/issue-core";
import { KeysetListController, type KeysetFrame, type KeysetListState } from "../keyset-list.js";
import { desktopMessages } from "../messages.js";

export type IssueItem = BridgeResult<"shared.listIssues">["items"][number];
export type IssueCounts = BridgeResult<"shared.getIssueCounts">;
/** Counts and export are optional so a bridge without them still lists issues (cards stay "—"). */
export type IssueListApi = {
  shared: Pick<BridgeApi["shared"], "listIssues"> & Partial<Pick<BridgeApi["shared"], "getIssueCounts">>;
  assets?: Partial<Pick<BridgeApi["assets"], "exportIssues">>;
};

export type IssueCountsState =
  | { status: "loading"; counts: null; error: null }
  | { status: "ready"; counts: IssueCounts; error: null }
  | { status: "error"; counts: null; error: string };

export type IssueExportState =
  | { status: "idle" | "exporting" | "saved"; error: null }
  | { status: "error"; error: string };

export type IssueCard = "OPEN" | "MINE" | "AWAITING_MY_REVIEW" | "OVERDUE";

export const ISSUE_PAGE_SIZE = 50;

export interface IssueListPayload {
  path: { projectId: string };
  query: NonNullable<Parameters<BridgeApi["shared"]["listIssues"]>[0]["query"]>;
}

export type IssueFieldError = "SEARCH_TOO_LONG" | "VIEW_CONFLICT" | "VIEW_NOT_SUPPORTED";

export interface IssueListState {
  view: IssueView;
  filters: IssueFilters;
  /** Set when buildIssueQuery rejects the view/filters; no request is sent while it is set. */
  fieldError: IssueFieldError | null;
  list: KeysetListState<IssueItem>;
  counts: IssueCountsState;
  exportState: IssueExportState;
}

export function fieldErrorMessage(code: IssueFieldError): string {
  const m = desktopMessages.issueList;
  if (code === "SEARCH_TOO_LONG") return m.searchTooLong;
  if (code === "VIEW_CONFLICT") return m.viewConflict;
  return m.notSupported;
}

/**
 * Issue list for one project. Create a new controller when the project changes:
 * disposing the old one discards its late responses (epoch), and items whose
 * projectId differs are dropped as a second guard.
 */
export class IssueListController {
  private view: IssueView = "ALL";
  private filters: IssueFilters = {};
  private fieldError: IssueFieldError | null = null;
  private query: IssueListPayload["query"] = {};
  private readonly list: KeysetListController<IssueItem, IssueListPayload>;
  private readonly listeners = new Set<() => void>();
  private state: IssueListState;
  private disposed = false;
  private counts: IssueCountsState = { status: "loading", counts: null, error: null };
  private countsGeneration = 0;
  private exportState: IssueExportState = { status: "idle", error: null };
  private exporting = false;

  constructor(
    private readonly api: IssueListApi,
    private readonly projectId: string,
    private readonly userId: string | null,
  ) {
    this.list = new KeysetListController<IssueItem, IssueListPayload>(
      async (payload): Promise<KeysetFrame<IssueItem>> => {
        const frame = await api.shared.listIssues(payload);
        if ("error" in frame) return frame;
        return {
          result: {
            items: frame.result.items.filter((i) => i.projectId === this.projectId),
            nextCursor: frame.result.nextCursor,
          },
        };
      },
      (cursor) => ({
        path: { projectId: this.projectId },
        query: cursor === null ? this.query : { ...this.query, cursor },
      }),
    );
    this.state = this.snapshot();
    this.list.subscribe(() => this.publish());
  }

  getState = (): IssueListState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** MINE, CREATED and AWAITING_MY_REVIEW need a UUID user id; without one the tab is disabled and no call is made. */
  canSelect(view: IssueView): boolean {
    if (view === "ALL") return true;
    return this.userId !== null;
  }

  load(): Promise<void> {
    return Promise.all([this.apply(), this.refreshCounts()]).then(() => undefined);
  }

  /**
   * Loads the four counts. Only the newest request may update state; a late older
   * response is dropped. While loading or after an error no numbers are shown.
   */
  async refreshCounts(): Promise<void> {
    if (this.disposed) return;
    const getIssueCounts = this.api.shared.getIssueCounts;
    if (getIssueCounts === undefined) return;
    const countsQuery = buildIssueCountsQuery(this.filters);
    const generation = ++this.countsGeneration;
    this.counts = { status: "loading", counts: null, error: null };
    this.publish();
    let next: IssueCountsState;
    try {
      const frame = await getIssueCounts(
        Object.keys(countsQuery).length === 0
          ? { path: { projectId: this.projectId } }
          : { path: { projectId: this.projectId }, query: countsQuery },
      );
      next = "error" in frame
        ? { status: "error", counts: null, error: frame.error.code }
        : { status: "ready", counts: frame.result, error: null };
    } catch {
      next = { status: "error", counts: null, error: "REQUEST_FAILED" };
    }
    if (this.disposed || generation !== this.countsGeneration) return;
    this.counts = next;
    this.publish();
  }

  /** Exports the current view + filters (no cursor/limit) through the main-process save dialog. */
  async exportCsv(): Promise<void> {
    const exportIssues = this.api.assets?.exportIssues;
    if (this.disposed || this.exporting || exportIssues === undefined || this.fieldError !== null) return;
    const built = buildIssueQuery(this.view, this.filters, { userId: this.userId });
    if (!built.ok) return;
    this.exporting = true;
    this.exportState = { status: "exporting", error: null };
    this.publish();
    let next: IssueExportState;
    try {
      const frame = await exportIssues({ projectId: this.projectId, query: toExportQuery(built.query) });
      if ("error" in frame) next = { status: "error", error: frame.error.code };
      else if (frame.result.cancelled) next = { status: "idle", error: null };
      else if (frame.result.saved) next = { status: "saved", error: null };
      else next = { status: "error", error: "INVALID_RESPONSE" };
    } catch {
      next = { status: "error", error: "REQUEST_FAILED" };
    }
    this.exporting = false;
    if (this.disposed) return;
    this.exportState = next;
    this.publish();
  }

  /** Reloads with the current view and filters; the explicit recovery after a rejected cursor (422). */
  reload(): Promise<void> {
    return this.apply();
  }

  setView(view: IssueView): Promise<void> {
    if (!this.canSelect(view)) return Promise.resolve();
    this.view = view;
    return this.apply();
  }

  /** True when any filter is set or the view is not the default; drives "Xóa bộ lọc". */
  hasActiveFilters(): boolean {
    return Object.keys(this.filters).length > 0 || this.view !== "ALL";
  }

  /** Back to the default query (view ALL, no filters, no search). */
  clearFilters(): Promise<void> {
    return this.replaceQuery("ALL", {});
  }

  /** A metric card replaces the current filters with the one that produced its count (not merged). */
  applyCard(card: IssueCard): Promise<void> {
    if (card === "MINE" || card === "AWAITING_MY_REVIEW") {
      if (!this.canSelect(card)) return Promise.resolve();
      // assignedToMe counts only open issues assigned to me, so the list needs open=true to match it.
      return this.replaceQuery(card, card === "MINE" ? { open: true } : {});
    }
    return this.replaceQuery("ALL", card === "OPEN" ? { open: true } : { overdue: true });
  }

  /** The card whose filter is exactly the current query, if any. */
  activeCard(): IssueCard | null {
    const keys = Object.keys(this.filters);
    if (this.view === "MINE" && keys.length === 1 && this.filters.open === true) return "MINE";
    if (this.view === "AWAITING_MY_REVIEW" && keys.length === 0) return "AWAITING_MY_REVIEW";
    if (this.view !== "ALL" || keys.length !== 1) return null;
    if (this.filters.open === true) return "OPEN";
    if (this.filters.overdue === true) return "OVERDUE";
    return null;
  }

  private replaceQuery(view: IssueView, filters: IssueFilters): Promise<void> {
    this.view = view;
    this.filters = filters;
    return Promise.all([this.apply(), this.refreshCounts()]).then(() => undefined);
  }

  setFilters(patch: Partial<{ -readonly [K in keyof IssueFilters]: IssueFilters[K] | undefined }>): Promise<void> {
    const next: { -readonly [K in keyof IssueFilters]: IssueFilters[K] } = { ...this.filters };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || v === "" || v === false) delete next[k as keyof IssueFilters];
      else (next as Record<string, unknown>)[k] = v;
    }
    const before = JSON.stringify(buildIssueCountsQuery(this.filters));
    this.filters = next;
    if (JSON.stringify(buildIssueCountsQuery(next)) === before) return this.apply();
    return Promise.all([this.apply(), this.refreshCounts()]).then(() => undefined);
  }

  loadMore(): Promise<void> {
    if (this.fieldError !== null) return Promise.resolve();
    return this.list.loadMore();
  }

  dispose(): void {
    this.disposed = true;
    this.list.dispose();
    this.listeners.clear();
  }

  private apply(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const built = buildIssueQuery(this.view, this.filters, { userId: this.userId ?? "" });
    if (this.view === "MINE" && this.userId === null) return Promise.resolve();
    if (!built.ok) {
      this.fieldError = built.code;
      this.publish();
      return Promise.resolve();
    }
    this.fieldError = null;
    this.query = { ...built.query, limit: ISSUE_PAGE_SIZE };
    return this.list.reload();
  }

  private snapshot(): IssueListState {
    return { view: this.view, filters: this.filters, fieldError: this.fieldError, list: this.list.getState(), counts: this.counts, exportState: this.exportState };
  }

  private publish(): void {
    this.state = this.snapshot();
    for (const l of this.listeners) l();
  }
}
