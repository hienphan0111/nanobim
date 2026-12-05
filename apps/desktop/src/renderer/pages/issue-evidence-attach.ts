import type { BridgeApi } from "@mach-bim/desktop-preload";

export type IssueEvidenceApi = {
  assets: Pick<BridgeApi["assets"], "pick" | "upload">;
  shared: Pick<BridgeApi["shared"], "finalizeUpload">;
};

/** Backend ISSUE_EVIDENCE limit. */
export const MAX_EVIDENCE_BYTES = 20 * 1024 * 1024;
const ALLOWED_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg"]);

export type AttachIssueEvidenceResult =
  | { ok: true; sourceRevisionId: string; fileName: string; sizeBytes: number }
  | { ok: false; kind: "cancelled" | "unsupported-type" | "too-large" | "failed"; code?: string };

const failed = (code?: string): AttachIssueEvidenceResult => ({ ok: false, kind: "failed", ...(code !== undefined ? { code } : {}) });

const codeOf = (e: unknown): string | undefined => {
  const code = typeof e === "object" && e !== null ? (e as { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : undefined;
};

/**
 * UI-free pick → upload → finalize of one ISSUE_EVIDENCE image. A wrong type or size is refused
 * before any upload. `newIntentId` is called once, for the single finalize; this helper never retries.
 */
export async function attachIssueEvidence(
  api: IssueEvidenceApi,
  projectId: string,
  newIntentId: () => string = () => globalThis.crypto.randomUUID(),
): Promise<AttachIssueEvidenceResult> {
  try {
    const picked = await api.assets.pick({ projectId, purpose: "ISSUE_EVIDENCE" });
    if ("error" in picked) return failed(codeOf(picked.error));
    const { cancelled, file } = picked.result;
    if (cancelled || file === null) return { ok: false, kind: "cancelled" };
    if (!ALLOWED_TYPES.has(file.mimeType)) return { ok: false, kind: "unsupported-type" };
    if (file.sizeBytes === 0 || file.sizeBytes > MAX_EVIDENCE_BYTES) return { ok: false, kind: "too-large" };

    const uploaded = await api.assets.upload({ projectId, handleId: file.handleId, purpose: "ISSUE_EVIDENCE" });
    if ("error" in uploaded) return failed(codeOf(uploaded.error));
    const { uploadId, sha256, sizeBytes } = uploaded.result;

    const intentId = newIntentId();
    const finalized = await api.shared.finalizeUpload(
      { path: { projectId, uploadId }, body: { sha256, sizeBytes } },
      { intentId },
    );
    if ("error" in finalized) return failed(codeOf(finalized.error));
    if (finalized.result.state === "REJECTED") return failed();
    return { ok: true, sourceRevisionId: finalized.result.sourceRevisionId, fileName: file.name, sizeBytes: file.sizeBytes };
  } catch (e) {
    return failed(codeOf(e));
  }
}
