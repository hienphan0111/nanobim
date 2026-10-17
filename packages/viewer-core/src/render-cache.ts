export interface RenderCacheStats {
  entries: number;
  bytes: number;
  hits: number;
  misses: number;
  evictions: number;
}

export interface PageRenderCacheOptions<T> {
  budgetBytes: number;
  onEvict?: (key: string, value: T) => void;
}

export function renderKey(documentRevisionId: string, pageIndex: number, scaleBucket: number | string): string {
  return `${documentRevisionId}:${pageIndex}:${scaleBucket}`;
}

interface Entry<T> {
  value: T;
  sizeBytes: number;
}

/** LRU cache bounded by total byte size. Map insertion order tracks recency (oldest first). */
export class PageRenderCache<T> {
  readonly budgetBytes: number;
  private readonly onEvict?: (key: string, value: T) => void;
  private readonly entries = new Map<string, Entry<T>>();
  private bytes = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;

  constructor(options: PageRenderCacheOptions<T>) {
    if (!Number.isFinite(options.budgetBytes) || options.budgetBytes < 0) {
      throw new RangeError("budgetBytes must be a finite non-negative number");
    }
    this.budgetBytes = options.budgetBytes;
    this.onEvict = options.onEvict;
  }

  /** Returns false (and changes nothing) when the item cannot fit the budget. */
  set(key: string, value: T, sizeBytes: number): boolean {
    if (!Number.isFinite(sizeBytes) || sizeBytes < 0) {
      throw new RangeError("sizeBytes must be a finite non-negative number");
    }
    if (sizeBytes > this.budgetBytes) return false;
    const existing = this.entries.get(key);
    if (existing) {
      this.entries.delete(key);
      this.bytes -= existing.sizeBytes;
      if (existing.value !== value) this.evicted(key, existing.value);
    }
    this.entries.set(key, { value, sizeBytes });
    this.bytes += sizeBytes;
    for (const [oldKey, old] of this.entries) {
      if (this.bytes <= this.budgetBytes) break;
      if (oldKey === key) continue;
      this.entries.delete(oldKey);
      this.bytes -= old.sizeBytes;
      this.evictions++;
      this.evicted(oldKey, old.value);
    }
    return true;
  }

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) {
      this.misses++;
      return undefined;
    }
    this.hits++;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  clear(): void {
    const old = [...this.entries];
    this.entries.clear();
    this.bytes = 0;
    for (const [key, entry] of old) this.evicted(key, entry.value);
  }

  stats(): RenderCacheStats {
    return {
      entries: this.entries.size,
      bytes: this.bytes,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
    };
  }

  private evicted(key: string, value: T): void {
    this.onEvict?.(key, value);
  }
}

interface InFlight<T> {
  key: string;
  pageIndex: number;
  controller: AbortController;
  promise: Promise<T | undefined>;
}

/**
 * Keeps at most one in-flight render per page slot (documentRevisionId + pageIndex).
 * Keys are `${documentRevisionId}:${pageIndex}:${scaleBucket}`.
 * Aborted renders resolve to undefined and never populate the cache.
 */
export class RenderScheduler<T> {
  private readonly inFlight = new Map<string, InFlight<T>>();

  constructor(
    private readonly cache: PageRenderCache<T>,
    private readonly sizeOf: (value: T) => number,
  ) {}

  request(key: string, render: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
    const { slot, pageIndex } = parseKey(key);
    const current = this.inFlight.get(slot);
    if (current && current.key !== key) {
      // A cached scale still supersedes pending work; allow an immediate retry of the old scale.
      this.inFlight.delete(slot);
      current.controller.abort();
    }

    const cached = this.cache.get(key);
    if (cached !== undefined) return Promise.resolve(cached);

    if (current?.key === key) return current.promise;

    const controller = new AbortController();
    const entry: InFlight<T> = {
      key,
      pageIndex,
      controller,
      promise: invoke(render, controller.signal).then(
        (value) => {
          if (controller.signal.aborted) return undefined;
          this.cache.set(key, value, this.sizeOf(value));
          return value;
        },
        (error: unknown) => {
          if (controller.signal.aborted) return undefined;
          throw error;
        },
      ).finally(() => {
        if (this.inFlight.get(slot) === entry) this.inFlight.delete(slot);
      }),
    };
    this.inFlight.set(slot, entry);
    return entry.promise;
  }

  /** Aborts renders for pages not in `visiblePageIndexes`. */
  cancelAllExcept(visiblePageIndexes: Iterable<number>): void {
    const visible = new Set(visiblePageIndexes);
    for (const [slot, entry] of this.inFlight) {
      if (visible.has(entry.pageIndex)) continue;
      entry.controller.abort();
      this.inFlight.delete(slot);
    }
  }
}

function parseKey(key: string): { slot: string; pageIndex: number } {
  const last = key.lastIndexOf(":");
  const prev = last > 0 ? key.lastIndexOf(":", last - 1) : -1;
  const pageIndex = prev >= 0 ? Number(key.slice(prev + 1, last)) : NaN;
  if (!Number.isInteger(pageIndex)) throw new RangeError(`invalid render key: ${key}`);
  return { slot: key.slice(0, last), pageIndex };
}

function invoke<T>(render: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> {
  try {
    return render(signal);
  } catch (error) {
    return Promise.reject(error);
  }
}
