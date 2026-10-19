import {
  initialProjectListState,
  nextProjectPage,
  setProjectFilter,
  toListProjectsPayload,
  validateProjectListState,
  type ProjectFilterKey,
  type ProjectFilters,
  type ProjectListState,
} from "@mach-bim/project-core";
import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { CurrentProjectStore } from "../current-project.js";
import { KeysetListController, type KeysetListState } from "../keyset-list.js";
import { desktopMessages, projectErrorMessage } from "../messages.js";

export const SEARCH_DEBOUNCE_MS = 300;

type ListProjects = BridgeApi["shared"]["listProjects"];
type ListFrame = Awaited<ReturnType<ListProjects>>;
type ListPayload = Parameters<ListProjects>[0];
export type ProjectItem = Extract<ListFrame, { result: unknown }>["result"]["items"][number];

export interface ProjectCatalogState {
  list: KeysetListState<ProjectItem>;
  filters: ProjectFilters;
  /** Localized field error for `q`, or null. */
  queryError: string | null;
  /** Localized text for the last failed request, or null. */
  errorMessage: string | null;
}

/** Framework-free state for the project catalog page; rows keep the server order. */
export class ProjectCatalogController {
  private listState: ProjectListState = initialProjectListState();
  private readonly list: KeysetListController<ProjectItem, ListPayload>;
  private readonly listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private queryError: string | null = null;
  private snapshot: ProjectCatalogState;
  private unsubscribe: () => void;

  constructor(
    api: { listProjects: ListProjects },
    private readonly project: CurrentProjectStore,
  ) {
    this.list = new KeysetListController<ProjectItem, ListPayload>(
      (payload) => api.listProjects(payload),
      (cursor) => toListProjectsPayload(nextProjectPage(this.listState, cursor)),
    );
    this.snapshot = this.build();
    this.unsubscribe = this.list.subscribe(() => this.publish());
  }

  getState = (): ProjectCatalogState => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  reload(): Promise<void> {
    return this.list.reload();
  }

  loadMore(): Promise<void> {
    return this.list.loadMore();
  }

  /** Applies a filter immediately (the cursor is dropped by setProjectFilter) and reloads. */
  setFilter<K extends ProjectFilterKey>(key: K, value: ProjectFilters[K]): Promise<void> {
    this.cancelPending();
    this.listState = setProjectFilter(this.listState, key, value);
    return this.apply();
  }

  /** Debounced variant for typing in the search box. */
  setSearch(q: string): void {
    this.cancelPending();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.setFilter("q", q);
    }, SEARCH_DEBOUNCE_MS);
  }

  /** Archived projects cannot be selected. Returns whether the selection was made. */
  select(item: ProjectItem): boolean {
    if (item.archived) return false;
    this.project.select({ projectId: item.id, code: item.code, name: item.name, timezone: item.timezone });
    return true;
  }

  dispose(): void {
    this.cancelPending();
    this.unsubscribe();
    this.list.dispose();
    this.listeners.clear();
  }

  private apply(): Promise<void> {
    const invalid = validateProjectListState(this.listState).length > 0;
    this.queryError = invalid ? desktopMessages.projectCatalog.queryTooLong : null;
    if (invalid) {
      this.publish();
      return Promise.resolve();
    }
    return this.list.reload();
  }

  private cancelPending(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private build(): ProjectCatalogState {
    const list = this.list.getState();
    return {
      list,
      filters: this.listState.filters,
      queryError: this.queryError,
      errorMessage: list.error === null ? null : projectErrorMessage(list.error),
    };
  }

  private publish(): void {
    this.snapshot = this.build();
    for (const l of this.listeners) l();
  }
}
