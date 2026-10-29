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
  private list: KeysetListController<ProjectItem, ListPayload>;
  private readonly listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private queryError: string | null = null;
  private snapshot: ProjectCatalogState;
  private unsubscribe: () => void;

  constructor(
    private readonly api: { listProjects: ListProjects },
    private readonly project: CurrentProjectStore,
  ) {
    this.list = this.createList();
    this.snapshot = this.build();
    this.unsubscribe = this.list.subscribe(() => this.publish());
  }

  getState = (): ProjectCatalogState => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** A fresh request lifecycle for each effect setup, including StrictMode replay. */
  start(): Promise<void> {
    this.resetList();
    return this.reload();
  }

  reload(): Promise<void> {
    this.cancelPending();
    return this.apply();
  }

  loadMore(): Promise<void> {
    if (this.timer !== undefined || this.queryError !== null) return Promise.resolve();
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
    // Keep the draft before scheduling so another filter cannot discard it.
    this.listState = setProjectFilter(this.listState, "q", q);
    this.validateQuery();
    if (this.queryError !== null) {
      this.resetList();
      return;
    }
    this.publish();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.apply();
    }, SEARCH_DEBOUNCE_MS);
  }

  /** Archived projects cannot be selected. Returns whether the selection was made. */
  select(item: ProjectItem): boolean {
    if (item.archived) return false;
    this.project.select({ projectId: item.id, code: item.code, name: item.name, timezone: item.timezone });
    return true;
  }

  /** Patches the loaded row with a fresh project (no reload); a row outside the loaded page is ignored. */
  patchItem(project: ProjectItem): void {
    const existing = this.list.getState().items.find((i) => i.id === project.id);
    if (existing === undefined) return;
    this.list.replace({
      ...existing,
      code: project.code,
      name: project.name,
      phase: project.phase,
      mode: project.mode,
      timezone: project.timezone,
      archived: project.archived,
    });
  }

  dispose(): void {
    this.cancelPending();
    this.unsubscribe();
    this.list.dispose();
    this.listeners.clear();
  }

  private apply(): Promise<void> {
    this.validateQuery();
    if (this.queryError !== null) {
      this.resetList();
      return Promise.resolve();
    }
    return this.list.reload();
  }

  private validateQuery(): void {
    this.queryError = validateProjectListState(this.listState).some((error) => error.code === "maxLength")
      ? desktopMessages.projectCatalog.queryTooLong
      : null;
  }

  private createList(): KeysetListController<ProjectItem, ListPayload> {
    return new KeysetListController<ProjectItem, ListPayload>(
      (payload) => this.api.listProjects(payload),
      (cursor) => toListProjectsPayload(nextProjectPage(this.listState, cursor)),
    );
  }

  private resetList(): void {
    this.unsubscribe();
    this.list.dispose();
    this.list = this.createList();
    this.unsubscribe = this.list.subscribe(() => this.publish());
    this.publish();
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
