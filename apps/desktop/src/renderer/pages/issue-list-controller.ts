import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { buildIssueQuery, type IssueFilters, type IssueView } from "@mach-bim/issue-core";
import { KeysetListController, type KeysetFrame, type KeysetListState } from "../keyset-list.js";
import { desktopMessages } from "../messages.js";

export type IssueItem = BridgeResult<"shared.listIssues">["items"][number];
export type IssueListApi = { shared: Pick<BridgeApi["shared"], "listIssues" | "getIssue"> };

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

  constructor(
    api: IssueListApi,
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

  /** MINE needs a UUID user id; without one the tab is disabled and no call is made. */
  canSelect(view: IssueView): boolean {
    if (view === "ALL") return true;
    return view === "MINE" && this.userId !== null;
  }

  load(): Promise<void> {
    return this.apply();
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

  setFilters(patch: Partial<{ -readonly [K in keyof IssueFilters]: IssueFilters[K] | undefined }>): Promise<void> {
    const next: { -readonly [K in keyof IssueFilters]: IssueFilters[K] } = { ...this.filters };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || v === "" || v === false) delete next[k as keyof IssueFilters];
      else (next as Record<string, unknown>)[k] = v;
    }
    this.filters = next;
    return this.apply();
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
    return { view: this.view, filters: this.filters, fieldError: this.fieldError, list: this.list.getState() };
  }

  private publish(): void {
    this.state = this.snapshot();
    for (const l of this.listeners) l();
  }
}
