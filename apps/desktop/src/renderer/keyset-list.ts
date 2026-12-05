import { desktopMessages } from "./messages.js";

export const MAX_LOADED_ITEMS = 2000;

/** Codes that mean the server rejected the cursor (HTTP 422); the list must be reloaded explicitly. */
const INVALID_CURSOR_CODES: ReadonlySet<string> = new Set([
  "INVALID_CURSOR",
  "CURSOR_INVALID",
  "CURSOR_EXPIRED",
  "UNPROCESSABLE_ENTITY",
  "422",
]);

/** True when the error code means the cursor was rejected and the list needs an explicit reload. */
export const isInvalidCursorError = (code: string | null): boolean => code !== null && INVALID_CURSOR_CODES.has(code);

export interface KeysetPage<Item> {
  items: readonly Item[];
  nextCursor: string | null;
}

export type KeysetFrame<Item> =
  | { result: KeysetPage<Item> }
  | { statusCode?: number; error: { code: string; message?: string } };

export interface KeysetListState<Item> {
  items: readonly Item[];
  nextCursor: string | null;
  loading: boolean;
  /** Error code of the last failed page, or null. */
  error: string | null;
  exhausted: boolean;
  /** True once MAX_LOADED_ITEMS is reached: loadMore is disabled and the user must refine filters. */
  capped: boolean;
  /** Localized hint shown when capped. */
  notice: string | null;
}

/**
 * Keyset pagination without a framework. The cursor is opaque and passed back verbatim.
 * Stale responses are discarded with an epoch; overlapping loadMore calls are coalesced.
 */
export class KeysetListController<Item extends { id: string }, Payload> {
  private state: KeysetListState<Item> = {
    items: [],
    nextCursor: null,
    loading: false,
    error: null,
    exhausted: false,
    capped: false,
    notice: null,
  };
  private readonly listeners = new Set<() => void>();
  private epoch = 0;
  private inFlight = false;
  private disposed = false;
  /** True once the first page of the current epoch has been accepted. */
  private started = false;

  constructor(
    private readonly fetchPage: (payload: Payload) => Promise<KeysetFrame<Item>>,
    private readonly payloadFor: (cursor: string | null) => Payload,
    private readonly maxItems = MAX_LOADED_ITEMS,
  ) {
    if (!Number.isInteger(maxItems) || maxItems < 1 || maxItems > MAX_LOADED_ITEMS) {
      throw new RangeError(`maxItems must be an integer between 1 and ${MAX_LOADED_ITEMS}`);
    }
  }

  getState = (): KeysetListState<Item> => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  reload(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.epoch += 1;
    this.started = false;
    this.inFlight = false;
    this.set({ items: [], nextCursor: null, exhausted: false, capped: false, notice: null, error: null });
    return this.fetch(null);
  }

  loadMore(): Promise<void> {
    const s = this.state;
    if (this.disposed || this.inFlight || !this.started || s.exhausted || s.capped) return Promise.resolve();
    if (s.nextCursor === null || s.nextCursor === "") return Promise.resolve();
    return this.fetch(s.nextCursor);
  }

  /** Puts a locally created item first; an item already loaded is moved to the front instead of duplicated. */
  prepend(item: Item): void {
    if (this.disposed) return;
    const rest = this.state.items.filter((i) => i.id !== item.id);
    const items = [item, ...rest.slice(0, this.maxItems - 1)];
    const truncated = rest.length >= this.maxItems;
    const capped = this.state.capped || truncated || (items.length === this.maxItems && this.state.nextCursor !== null);
    this.set({
      items,
      exhausted: this.state.exhausted && !truncated,
      capped,
      notice: capped ? desktopMessages.refineFilters : null,
    });
  }

  /** Replaces a loaded item in place; an item that is not loaded is not inserted. */
  replace(item: Item): void {
    if (this.disposed || !this.state.items.some((i) => i.id === item.id)) return;
    this.set({ items: this.state.items.map((i) => (i.id === item.id ? item : i)) });
  }

  /** Back to the empty state without a request; any reply still in flight is dropped. */
  clear(): void {
    if (this.disposed) return;
    this.epoch += 1;
    this.started = false;
    this.inFlight = false;
    this.set({ items: [], nextCursor: null, loading: false, exhausted: false, capped: false, notice: null, error: null });
  }

  dispose(): void {
    this.disposed = true;
    this.epoch += 1;
    this.inFlight = false;
    this.listeners.clear();
  }

  private async fetch(cursor: string | null): Promise<void> {
    const epoch = this.epoch;
    this.inFlight = true;
    this.set({ loading: true, error: null });
    let frame: KeysetFrame<Item> | undefined;
    let failed = false;
    try {
      frame = await this.fetchPage(this.payloadFor(cursor));
    } catch {
      failed = true;
    }
    if (epoch !== this.epoch) return;
    this.inFlight = false;
    if (failed || !frame) return this.set({ loading: false, error: "INTERNAL" });
    if ("error" in frame) {
      const code = frame.error.code;
      if (frame.statusCode === 422 || INVALID_CURSOR_CODES.has(code)) {
        this.started = false;
        return this.set({ items: [], nextCursor: null, loading: false, error: code, exhausted: false, capped: false, notice: null });
      }
      return this.set({ loading: false, error: code });
    }
    this.started = true;
    const seen = new Set(this.state.items.map((i) => i.id));
    const merged = [...this.state.items];
    let truncated = false;
    for (const item of frame.result.items) {
      if (seen.has(item.id)) continue;
      if (merged.length === this.maxItems) {
        truncated = true;
        break;
      }
      seen.add(item.id);
      merged.push(item);
    }
    const next = frame.result.nextCursor;
    // Even a final server page is incomplete locally if the item cap dropped rows.
    const end = !truncated && (next === null || next === "");
    const capped = truncated || (!end && merged.length >= this.maxItems);
    this.set({
      items: merged,
      nextCursor: end ? null : next,
      loading: false,
      error: null,
      exhausted: end,
      capped,
      notice: capped ? desktopMessages.refineFilters : null,
    });
  }

  private set(patch: Partial<KeysetListState<Item>>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }
}
