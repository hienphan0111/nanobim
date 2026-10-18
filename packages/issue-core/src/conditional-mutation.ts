// Client-side helpers for versioned mutations. The server owns the ETag and
// every policy decision; the client only echoes the ETag and shows a diff.

export interface EtagResponse {
  resource: string;
  headers: Record<string, string | undefined>;
}

export interface EtagStore {
  rememberEtag(response: EtagResponse): void;
  /** Header to send with the next mutation, or undefined if no ETag was seen. */
  ifMatchFor(resource: string): { "If-Match": string } | undefined;
}

// The ETag is opaque: stored and returned byte for byte, never derived from `revision`.
export function createEtagStore(): EtagStore {
  const etags = new Map<string, string>();
  return {
    rememberEtag({ resource, headers }) {
      for (const [name, value] of Object.entries(headers)) {
        if (name.toLowerCase() === "etag" && value !== undefined) {
          etags.set(resource, value);
          return;
        }
      }
    },
    ifMatchFor(resource) {
      const etag = etags.get(resource);
      return etag === undefined ? undefined : { "If-Match": etag };
    },
  };
}

export type ChangedBy = "local" | "server" | "both";

export interface FieldChange {
  field: string;
  changedBy: ChangedBy;
  base: unknown;
  local: unknown;
  server: unknown;
}

export interface ConflictResolution {
  kind: "NO_CONFLICT" | "CONFLICT";
  /** Every field that differs from base. "both" means both sides changed it to different values. */
  fields: FieldChange[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Structural equality so nested fields such as `source` compare by value, not by key order.
function same(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => same(item, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].every((key) => same(a[key], b[key]));
  }
  return Object.is(a, b);
}

// 3-way diff for the UI. Never merges and never picks a winner: the user decides.
export function resolveConflict(
  local: Record<string, unknown>,
  base: Record<string, unknown>,
  server: Record<string, unknown>,
): ConflictResolution {
  const names = new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(server)]);
  const fields: FieldChange[] = [];
  for (const field of names) {
    const localChanged = !same(local[field], base[field]);
    const serverChanged = !same(server[field], base[field]);
    if (!localChanged && !serverChanged) continue;
    if (localChanged && serverChanged && same(local[field], server[field])) continue;
    const changedBy: ChangedBy = localChanged && serverChanged ? "both" : localChanged ? "local" : "server";
    fields.push({ field, changedBy, base: base[field], local: local[field], server: server[field] });
  }
  return { kind: fields.some((f) => f.changedBy === "both") ? "CONFLICT" : "NO_CONFLICT", fields };
}
