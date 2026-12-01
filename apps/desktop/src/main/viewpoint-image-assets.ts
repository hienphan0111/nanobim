import { randomUUID } from "node:crypto";

export const VIEWPOINT_IMAGE_MAX_ENTRIES = 4;
export const VIEWPOINT_IMAGE_TTL_MS = 10 * 60_000;

export type ImageMediaType = "image/png" | "image/jpeg";

interface Entry {
  bytes: Uint8Array;
  mediaType: ImageMediaType;
  expiresAtMs: number;
}

export interface ViewpointImageAssetsOptions {
  now?: () => number;
  newId?: () => string;
  maxEntries?: number;
  ttlMs?: number;
}

/** In-memory PNG/JPEG handles (media type from magic bytes) served over app://mach-bim/__viewpoint-image/<id>; bounded, expiring, never persisted. */
export class ViewpointImageAssets {
  private readonly entries = new Map<string, Entry>();
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly maxEntries: number;
  private readonly ttlMs: number;

  constructor(options: ViewpointImageAssetsOptions = {}) {
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? randomUUID;
    this.maxEntries = options.maxEntries ?? VIEWPOINT_IMAGE_MAX_ENTRIES;
    this.ttlMs = options.ttlMs ?? VIEWPOINT_IMAGE_TTL_MS;
  }

  /** Stores the bytes under a fresh random id, evicting the oldest entries beyond the limit. */
  register(bytes: Uint8Array, mediaType: ImageMediaType = "image/png"): { id: string; expiresAt: string } {
    this.prune();
    const id = this.newId();
    const expiresAtMs = this.now() + this.ttlMs;
    this.entries.set(id, { bytes, mediaType, expiresAtMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
    return { id, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  /** Returns the bytes, or undefined for an unknown or expired id. */
  get(id: string): Uint8Array | undefined {
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    if (entry.expiresAtMs <= this.now()) {
      this.entries.delete(id);
      return undefined;
    }
    return entry.bytes;
  }

  /** Media type of a live entry (decided at registration from magic bytes), or undefined. */
  mediaTypeOf(id: string): ImageMediaType | undefined {
    return this.get(id) === undefined ? undefined : this.entries.get(id)?.mediaType;
  }

  clear(): void {
    this.entries.clear();
  }

  private prune(): void {
    const now = this.now();
    for (const [id, entry] of this.entries) if (entry.expiresAtMs <= now) this.entries.delete(id);
  }
}
