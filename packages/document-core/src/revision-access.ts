export interface RevisionLike {
  state: "QUARANTINED" | "PROCESSING" | "READY" | "REJECTED";
  sha256: string | null;
}

export type AccessBadge = "READY" | "QUARANTINED" | "PROCESSING" | "REJECTED" | "MISSING_CHECKSUM";

/**
 * Display-only badge key for a revision. NOT authoritative: download rights
 * and AI readability are backend decisions (downloads are granted via
 * `getSourceDownload` -> `download-grant.json`).
 */
export function revisionAccessBadge(revision: RevisionLike): AccessBadge {
  if (revision.state !== "READY") return revision.state;
  return revision.sha256 === null ? "MISSING_CHECKSUM" : "READY";
}
