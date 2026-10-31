import { describe, expect, it, vi } from "vitest";
import { DocumentUploadController, type DocumentUploadApi } from "./document-upload-controller.js";

const UUID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const file = { handleId: "h1", name: "a.pdf", mimeType: "application/pdf", sizeBytes: 3 };
const ok = (result: unknown, statusCode = 200) => ({ ok: true, statusCode, result });
const asset = { assetId: UUID(3), sourceRevisionId: UUID(2), sha256: "x", state: "PROCESSING", jobId: UUID(1) };

describe("DocumentUploadController", () => {
  it.each(["FAILED", "PARTIAL"])("ends failed and never creates a document when the scan job is %s", async (state) => {
    vi.useFakeTimers();
    try {
      const api = {
        assets: {
          pick: vi.fn().mockResolvedValue(ok({ cancelled: false, file })),
          upload: vi.fn().mockResolvedValue(ok({ uploadId: "u1", sha256: "abc", sizeBytes: 3 })),
        },
        shared: {
          finalizeUpload: vi.fn().mockResolvedValue(ok(asset, 202)),
          getJob: vi.fn().mockResolvedValue(ok({
            jobId: UUID(1), state, progress: 0, correlationId: UUID(9),
            error: { code: "X", message: "m", correlationId: UUID(9), retryable: false },
          })),
          cancelJob: vi.fn(),
          createDocument: vi.fn(),
        },
      };
      const c = new DocumentUploadController(api as unknown as DocumentUploadApi, UUID(100), "owner-1", () => undefined);
      c.setField("code", "A-01");
      c.setField("name", "n");
      c.submit();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(c.getState().upload.step).toBe("failed");
      expect(c.getState().error).toEqual({ code: `JOB_${state}` });
      expect(api.shared.createDocument).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
