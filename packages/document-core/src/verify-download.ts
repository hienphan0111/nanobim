import { createHash } from "node:crypto";

export type DownloadVerification = { ok: true } | { ok: false; code: "CHECKSUM_MISMATCH" };

/** Compares the bytes' SHA-256 with the download grant's `sha256`. Runs in main. */
export async function verifyDownloadedBytes(
  grantSha256: string,
  bytes: Uint8Array | AsyncIterable<Uint8Array>,
): Promise<DownloadVerification> {
  const hash = createHash("sha256");
  if (bytes instanceof Uint8Array) {
    hash.update(bytes);
  } else {
    for await (const chunk of bytes) hash.update(chunk);
  }
  return hash.digest("hex") === grantSha256 ? { ok: true } : { ok: false, code: "CHECKSUM_MISMATCH" };
}
