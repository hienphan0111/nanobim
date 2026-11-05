import {
  SNAPSHOT_SCOPE_KINDS,
  validateFields,
  type SnapshotScopeKind,
} from "./snapshot-form.js";

export const SNAPSHOT_LAST_USED_KEY = "machbim.modelCheck.lastSnapshot";
export const MAX_REMEMBERED_USERS = 20;

export interface SnapshotLastUsed {
  kind: SnapshotScopeKind;
  fields: string[];
}

type Entry = SnapshotLastUsed & { w?: number };
type Store = { v: 1; byUser: Record<string, Entry> };

type LastUsedStorage = Pick<Storage, "getItem" | "setItem">;

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

function parseEntry(raw: unknown): Entry | null {
  if (!isRecord(raw)) return null;
  const kind = SNAPSHOT_SCOPE_KINDS.find((k) => k === raw.kind);
  if (kind === undefined || !Array.isArray(raw.fields)) return null;
  if (!raw.fields.every((f): f is string => typeof f === "string")) return null;
  const checked = validateFields(raw.fields.join("\n"));
  if (!checked.ok) return null;
  const w = typeof raw.w === "number" && Number.isFinite(raw.w) ? raw.w : 0;
  return { kind, fields: checked.values, w };
}

function readStore(storage: LastUsedStorage | undefined): Store | null {
  if (storage === undefined) return null;
  try {
    const text = storage.getItem(SNAPSHOT_LAST_USED_KEY);
    if (text === null)
      return { v: 1, byUser: Object.create(null) as Record<string, Entry> };
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed) || parsed.v !== 1 || !isRecord(parsed.byUser))
      return null;
    const byUser = Object.create(null) as Record<string, Entry>;
    for (const [k, v] of Object.entries(parsed.byUser)) {
      const e = parseEntry(v);
      if (e !== null) byUser[k] = e;
    }
    return { v: 1, byUser };
  } catch {
    return null;
  }
}

export function load(
  storage: LastUsedStorage | undefined,
  userKey: string | undefined,
): SnapshotLastUsed | null {
  if (userKey === undefined || userKey === "") return null;
  const entry = readStore(storage)?.byUser[userKey];
  return entry === undefined
    ? null
    : { kind: entry.kind, fields: [...entry.fields] };
}

export function save(
  storage: LastUsedStorage | undefined,
  userKey: string | undefined,
  value: SnapshotLastUsed,
): void {
  if (storage === undefined || userKey === undefined || userKey === "") return;
  try {
    const checked = validateFields(value.fields.join("\n"));
    if (!checked.ok || !SNAPSHOT_SCOPE_KINDS.includes(value.kind)) return;
    // Unreadable existing data is replaced rather than preserved.
    const store = readStore(storage) ?? {
      v: 1 as const,
      byUser: Object.create(null) as Record<string, Entry>,
    };
    const entries = Object.entries(store.byUser);
    const next = Math.max(0, ...entries.map(([, e]) => e.w ?? 0)) + 1;
    const others = entries
      .filter(([k]) => k !== userKey)
      .sort((a, b) => (a[1].w ?? 0) - (b[1].w ?? 0));
    const kept = others.slice(
      Math.max(0, others.length - (MAX_REMEMBERED_USERS - 1)),
    );
    const byUser: Record<string, Entry> = {};
    for (const [k, e] of kept) byUser[k] = e;
    byUser[userKey] = { kind: value.kind, fields: checked.values, w: next };
    storage.setItem(SNAPSHOT_LAST_USED_KEY, JSON.stringify({ v: 1, byUser }));
  } catch {
    // storage unavailable or full: nothing is remembered
  }
}
