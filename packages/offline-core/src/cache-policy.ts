// Display-side helpers only. The offline cache (namespacing, eviction) belongs
// to the C# agent; thresholds are injected because DEC2-06/DEC2-16 are pending.

export interface CacheEntryInfo {
  /** ISO-8601 time of the last successful sync. */
  lastSyncAt: string;
}

export interface DraftInfo {
  /** ISO-8601 time the draft was created and left unsent. */
  createdAt: string;
}

export interface DraftWarningConfig {
  draftWarningMs: number;
}

/**
 * True while the entry is younger than `ttlMs`.
 * Boundary is fail-closed: an entry exactly at its TTL is expired.
 * An unparseable timestamp is treated as expired.
 */
export function isWithinTtl(entry: CacheEntryInfo, now: Date, ttlMs: number): boolean {
  const last = Date.parse(entry.lastSyncAt);
  if (Number.isNaN(last)) return false;
  return now.getTime() - last < ttlMs;
}

/** True once a draft has been unsent for strictly more than the configured threshold. Never expires drafts. */
export function draftWarning(draft: DraftInfo, now: Date, config: DraftWarningConfig): boolean {
  const created = Date.parse(draft.createdAt);
  if (Number.isNaN(created)) return false;
  return now.getTime() - created > config.draftWarningMs;
}
