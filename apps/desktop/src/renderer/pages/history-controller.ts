import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import {
  initialAuditState,
  setAuditFilters,
  toReadAuditPayload,
  type AuditState,
  type ReadAuditPayload,
} from "@mach-bim/settings-core";
import { KeysetListController, type KeysetFrame, type KeysetListState } from "../keyset-list.js";

export type AuditItem = BridgeResult<"shared.readAudit">["items"][number];
export type HistoryApi = { shared: Pick<BridgeApi["shared"], "readAudit"> };

export const HISTORY_PAGE_SIZE = 50;
export const MAX_SEARCH_LENGTH = 200;

export interface HistoryState {
  q: string;
  /** True when q is over the limit; no request is sent while it is set. */
  searchTooLong: boolean;
  list: KeysetListState<AuditItem>;
}

/**
 * Audit history for one project. Create a new controller when the project changes:
 * disposing the old one discards its late pages, and items whose projectId differs are dropped.
 */
export class HistoryController {
  private audit: AuditState;
  private searchTooLong = false;
  private readonly list: KeysetListController<AuditItem, ReadAuditPayload>;
  private readonly listeners = new Set<() => void>();
  private state: HistoryState;
  private disposed = false;

  constructor(
    api: HistoryApi,
    private readonly projectId: string,
  ) {
    this.audit = { ...initialAuditState(projectId), limit: HISTORY_PAGE_SIZE };
    this.list = new KeysetListController<AuditItem, ReadAuditPayload>(
      async (payload): Promise<KeysetFrame<AuditItem>> => {
        const frame = await api.shared.readAudit(payload);
        if ("error" in frame) return frame;
        const items = frame.result.items.filter((i) => i.projectId === this.projectId);
        const dropped = frame.result.items.length - items.length;
        if (dropped > 0) console.warn(`history: dropped ${dropped} audit item(s) from another project`);
        return { result: { items, nextCursor: frame.result.nextCursor } };
      },
      (cursor) => toReadAuditPayload({ ...this.audit, cursor }),
    );
    this.state = this.snapshot();
    this.list.subscribe(() => this.publish());
  }

  getState = (): HistoryState => this.state;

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
    this.audit = setAuditFilters(this.audit, { q });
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
    if (Array.from(this.audit.filters.q ?? "").length > MAX_SEARCH_LENGTH) {
      this.searchTooLong = true;
      this.publish();
      return Promise.resolve();
    }
    this.searchTooLong = false;
    return this.list.reload();
  }

  private snapshot(): HistoryState {
    return { q: this.audit.filters.q ?? "", searchTooLong: this.searchTooLong, list: this.list.getState() };
  }

  private publish(): void {
    this.state = this.snapshot();
    for (const l of this.listeners) l();
  }
}
