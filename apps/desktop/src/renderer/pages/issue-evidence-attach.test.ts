import { describe, expect, it, vi } from "vitest";
import { MAX_EVIDENCE_BYTES, attachIssueEvidence, type IssueEvidenceApi } from "./issue-evidence-attach.js";

const P = "00000000-0000-4000-8000-000000000100";
const REV = "00000000-0000-4000-8000-000000000002";
const ok = (result: unknown) => ({ ok: true, statusCode: 200, result });
const err = (code: string) => ({ ok: false, statusCode: 500, error: { code, message: "m", retryable: false } });
const file = (over: Record<string, unknown> = {}) => ({ handleId: "h1", name: "a.png", mimeType: "image/png", sizeBytes: 10, ...over });

function setup(over: { pick?: unknown; upload?: unknown; finalize?: unknown } = {}) {
  const api = {
    assets: {
      pick: vi.fn().mockResolvedValue(over.pick ?? ok({ cancelled: false, file: file() })),
      upload: vi.fn().mockResolvedValue(over.upload ?? ok({ uploadId: "u1", sha256: "abc", sizeBytes: 10 })),
    },
    shared: {
      finalizeUpload: vi.fn().mockResolvedValue(over.finalize ?? ok({ assetId: "a", sourceRevisionId: REV, sha256: "abc", state: "READY", jobId: "j" })),
    },
  };
  return { api, run: (id?: () => string) => attachIssueEvidence(api as unknown as IssueEvidenceApi, P, id) };
}

describe("attachIssueEvidence", () => {
  it.each([
    ["image/gif", 10, "unsupported-type"],
    ["image/png", 0, "too-large"],
    ["image/png", MAX_EVIDENCE_BYTES + 1, "too-large"],
  ])("refuses %s of %d bytes before any upload", async (mimeType, sizeBytes, kind) => {
    const t = setup({ pick: ok({ cancelled: false, file: file({ mimeType, sizeBytes }) }) });
    expect(await t.run()).toEqual({ ok: false, kind });
    expect(t.api.assets.upload).not.toHaveBeenCalled();
    expect(t.api.shared.finalizeUpload).not.toHaveBeenCalled();
  });

  it("a cancelled pick makes no further call", async () => {
    const t = setup({ pick: ok({ cancelled: true, file: null }) });
    expect(await t.run()).toEqual({ ok: false, kind: "cancelled" });
    expect(t.api.assets.pick).toHaveBeenCalledWith({ projectId: P, purpose: "ISSUE_EVIDENCE" });
    expect(t.api.assets.upload).not.toHaveBeenCalled();
  });

  it.each([
    ["image/png", MAX_EVIDENCE_BYTES],
    ["image/jpeg", 1],
  ])("runs pick → upload → finalize for %s", async (mimeType, sizeBytes) => {
    const t = setup({ pick: ok({ cancelled: false, file: file({ mimeType, sizeBytes, name: "x" }) }) });
    expect(await t.run(() => "intent-1")).toEqual({ ok: true, sourceRevisionId: REV, fileName: "x", sizeBytes });
    expect(t.api.assets.upload).toHaveBeenCalledWith({ projectId: P, handleId: "h1", purpose: "ISSUE_EVIDENCE" });
    expect(t.api.shared.finalizeUpload).toHaveBeenCalledWith(
      { path: { projectId: P, uploadId: "u1" }, body: { sha256: "abc", sizeBytes: 10 } },
      { intentId: "intent-1" },
    );
  });

  it("a failed upload returns failed with the bridge error code and skips finalize", async () => {
    const t = setup({ upload: err("UPLOAD_TRANSPORT_FAILED") });
    expect(await t.run()).toEqual({ ok: false, kind: "failed", code: "UPLOAD_TRANSPORT_FAILED" });
    expect(t.api.shared.finalizeUpload).not.toHaveBeenCalled();
  });

  it("a REJECTED finalize is failed; a failed finalize carries its code", async () => {
    const rejected = setup({ finalize: ok({ assetId: "a", sourceRevisionId: REV, sha256: "abc", state: "REJECTED", jobId: "j" }) });
    expect(await rejected.run()).toEqual({ ok: false, kind: "failed" });
    expect(await setup({ finalize: err("OFFLINE") }).run()).toEqual({ ok: false, kind: "failed", code: "OFFLINE" });
  });

  it("a thrown bridge call is failed", async () => {
    const t = setup();
    t.api.assets.pick.mockRejectedValue(new Error("boom"));
    expect(await t.run()).toEqual({ ok: false, kind: "failed" });
  });
});
