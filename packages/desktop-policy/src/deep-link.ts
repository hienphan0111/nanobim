export type DeepLinkTarget =
  | { kind: "project"; projectId: string }
  | { kind: "issue"; projectId: string; issueId: string };

export type DeepLinkResult =
  | { ok: true; target: DeepLinkTarget }
  | { ok: false; code: "DEEP_LINK_REJECTED" };

const MAX_DEEP_LINK_LENGTH = 512;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
// Anchored whole-string match: any query, fragment, encoding, extra segment or
// whitespace falls outside the grammar and is rejected.
const DEEP_LINK = new RegExp(`^mach-bim://projects/(${UUID})(?:/issues/(${UUID}))?$`, "i");

const REJECTED: DeepLinkResult = { ok: false, code: "DEEP_LINK_REJECTED" };

export function parseDeepLink(raw: string): DeepLinkResult {
  if (typeof raw !== "string" || raw.length > MAX_DEEP_LINK_LENGTH) return REJECTED;
  const match = DEEP_LINK.exec(raw);
  if (!match) return REJECTED;
  const projectId = match[1]!.toLowerCase();
  const issueId = match[2]?.toLowerCase();
  return {
    ok: true,
    target: issueId === undefined ? { kind: "project", projectId } : { kind: "issue", projectId, issueId },
  };
}

/** Client-side route for a target. Navigation only; never a mutating action. */
export function toRoute(target: DeepLinkTarget): string {
  return target.kind === "project"
    ? `/projects/${target.projectId}`
    : `/projects/${target.projectId}/issues/${target.issueId}`;
}

/** Holds the latest deep link received while signed out. */
export class PendingDeepLink {
  #pending: DeepLinkTarget | null = null;

  set(target: DeepLinkTarget): void {
    this.#pending = target;
  }

  /** Returns the pending target only if ACL allows it; cleared either way, including on ACL failure. */
  async takeAfterAuth(resolveAcl: (target: DeepLinkTarget) => Promise<boolean>): Promise<DeepLinkTarget | null> {
    const target = this.#pending;
    this.#pending = null;
    if (target === null) return null;
    try {
      return (await resolveAcl(target)) ? target : null;
    } catch {
      return null;
    }
  }
}
