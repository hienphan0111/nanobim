export interface SnapshotScopeHashInput {
  kind: string;
  elementRefs: readonly string[];
  viewUniqueId?: string;
  includeLinks: boolean;
  fields: readonly string[];
}

/** Dedupe, then sort by unsigned UTF-16 code units (culture-independent). */
const ordinal = (values: readonly string[]): string[] =>
  [...new Set(values)].sort((a, b) => {
    if (a < b) return -1;
    return a > b ? 1 : 0;
  });

/** Canonical compact JSON per the snapshot-request.json scopeHash rule. */
export function snapshotScopeCanonical(input: SnapshotScopeHashInput): string {
  return JSON.stringify({
    kind: input.kind,
    elementRefs: ordinal(input.elementRefs),
    viewUniqueId: input.viewUniqueId ?? null,
    includeLinks: input.includeLinks,
    fields: ordinal(input.fields),
  });
}

export async function snapshotScopeHash(input: SnapshotScopeHashInput): Promise<string> {
  const bytes = new TextEncoder().encode(snapshotScopeCanonical(input));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
