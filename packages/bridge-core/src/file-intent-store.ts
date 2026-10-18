import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { open, rename, unlink } from "node:fs/promises";
import type { ClaimResult, IntentRecord, IntentStore } from "./idempotency.js";

export class IntentStoreCorruptError extends Error {
  readonly code = "INTENT_STORE_CORRUPT";
  // The path stays off the message so logging the error cannot leak it (SEC-10).
  constructor(readonly path: string, reason: string) {
    super(`Intent store file is corrupt: ${reason}`);
    this.name = "IntentStoreCorruptError";
  }
}

export class IntentStoreLockedError extends Error {
  readonly code = "INTENT_STORE_LOCKED";
  constructor(readonly path: string) {
    super("Intent store is already open by another instance");
    this.name = "IntentStoreLockedError";
  }
}

type StoredEntry = { record: IntentRecord; createdAt: number };

const isString = (v: unknown): v is string => typeof v === "string";

function parseEntries(path: string, text: string): Map<string, StoredEntry> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new IntentStoreCorruptError(path, "invalid JSON");
  }
  if (!Array.isArray(raw)) throw new IntentStoreCorruptError(path, "expected an array of entries");
  const entries = new Map<string, StoredEntry>();
  for (const item of raw as unknown[]) {
    const [scopeKey, entry] = Array.isArray(item) ? (item as unknown[]) : [];
    const e = entry as Partial<Record<keyof StoredEntry, unknown>> | null | undefined;
    const r = e?.record as Partial<Record<keyof IntentRecord, unknown>> | null | undefined;
    if (
      !isString(scopeKey) ||
      typeof e?.createdAt !== "number" ||
      !Number.isFinite(e.createdAt) ||
      !isString(r?.idempotencyKey) ||
      !isString(r.method) ||
      !isString(r.payloadHash)
    ) {
      throw new IntentStoreCorruptError(path, "malformed entry");
    }
    entries.set(scopeKey, {
      createdAt: e.createdAt,
      record: { idempotencyKey: r.idempotencyKey, method: r.method, payloadHash: r.payloadHash },
    });
  }
  return entries;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function acquireLock(lockPath: string, path: string): void {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, "wx");
      try {
        writeSync(fd, String(process.pid));
      } finally {
        closeSync(fd);
      }
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      let pid = Number.NaN;
      try {
        pid = Number.parseInt(readFileSync(lockPath, "utf8"), 10);
      } catch {
        // Lock vanished between attempts; retry.
        continue;
      }
      if (Number.isInteger(pid) && pid > 0 && isPidAlive(pid)) throw new IntentStoreLockedError(path);
      if (!Number.isInteger(pid)) throw new IntentStoreLockedError(path); // possibly mid-write
      try {
        unlinkSync(lockPath); // owner is dead: take over
      } catch {
        // someone else took it over first; the retry will report the lock
      }
    }
  }
  throw new IntentStoreLockedError(path);
}

/**
 * Intent store persisted as one JSON file. The instance owns the file exclusively
 * (`<path>.lock`) until `close()`; every mutation is serialised and written atomically
 * (temp file + rename). It only answers get/claim and never triggers sends.
 */
export class FileIntentStore implements IntentStore {
  private entries: Map<string, StoredEntry>;
  private readonly lockPath: string;
  private tail: Promise<unknown> = Promise.resolve();
  private closed = false;
  private tmpCounter = 0;

  constructor(
    private readonly path: string,
    private readonly now: () => number = Date.now,
  ) {
    this.lockPath = `${path}.lock`;
    acquireLock(this.lockPath, path);
    try {
      this.entries = existsSync(path) ? parseEntries(path, readFileSync(path, "utf8")) : new Map();
    } catch (err) {
      this.releaseLock();
      throw err;
    }
  }

  async get(scopeKey: string): Promise<IntentRecord | undefined> {
    return this.serialize(async () => this.entries.get(scopeKey)?.record);
  }

  async claim(scopeKey: string, record: IntentRecord): Promise<ClaimResult> {
    return this.serialize(async () => {
      const existing = this.entries.get(scopeKey);
      if (existing) return { claimed: false, existing: existing.record };
      const next = new Map(this.entries);
      next.set(scopeKey, { record, createdAt: this.now() });
      await this.persist(next);
      return { claimed: true };
    });
  }

  /**
   * Removes intents with `now - createdAt > olderThanMs`; returns how many were removed.
   * The library runs no timer: the host must call this on a schedule.
   */
  async prune(olderThanMs: number, now: number = this.now()): Promise<number> {
    return this.serialize(async () => {
      const next = new Map(this.entries);
      for (const [scopeKey, entry] of this.entries) {
        if (now - entry.createdAt > olderThanMs) next.delete(scopeKey);
      }
      const removed = this.entries.size - next.size;
      if (removed > 0) await this.persist(next);
      return removed;
    });
  }

  /** Waits for pending writes, then releases the file lock. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.tail.catch(() => undefined);
    this.releaseLock();
  }

  private releaseLock(): void {
    try {
      unlinkSync(this.lockPath);
    } catch {
      // already gone
    }
  }

  private serialize<T>(op: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error("FileIntentStore is closed"));
    const run = this.tail.then(op, op);
    this.tail = run.catch(() => undefined);
    return run;
  }

  private async persist(next: Map<string, StoredEntry>): Promise<void> {
    const tmp = `${this.path}.${process.pid}.${this.tmpCounter++}.tmp`;
    try {
      // Flush before rename so an acknowledged claim survives an OS crash, not just a process crash.
      const handle = await open(tmp, "w");
      try {
        await handle.writeFile(JSON.stringify([...next]), "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(tmp, this.path);
    } catch (err) {
      await unlink(tmp).catch(() => undefined);
      throw err;
    }
    this.entries = next;
  }
}
