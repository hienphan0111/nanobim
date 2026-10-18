import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { CONTRACTS_DIR, validate } from "@mach-bim/contracts";
import { verifyDownloadedBytes } from "./verify-download.js";

const grant = JSON.parse(readFileSync(`${CONTRACTS_DIR}/examples/download-grant.json`, "utf8")) as {
  sha256: string;
};
const bytes = new TextEncoder().encode("hello world");
// Published SHA-256 of "hello world": an independent oracle, not computed by the code under test.
const sha = "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9";

async function* chunks(b: Uint8Array) {
  yield b.slice(0, 4);
  yield b.slice(4);
}

describe("verifyDownloadedBytes", () => {
  it("example grant is schema-valid", () => expect(validate("download-grant", grant).ok).toBe(true));
  it("accepts matching buffer and stream", async () => {
    expect(await verifyDownloadedBytes(sha, bytes)).toEqual({ ok: true });
    expect(await verifyDownloadedBytes(sha, chunks(bytes))).toEqual({ ok: true });
  });
  it("rejects a one-byte change", async () => {
    const bad = bytes.slice();
    bad.set([(bytes[0] ?? 0) ^ 1], 0);
    const mismatch = { ok: false, code: "CHECKSUM_MISMATCH" };
    expect(await verifyDownloadedBytes(sha, bad)).toEqual(mismatch);
    expect(await verifyDownloadedBytes(sha, chunks(bad))).toEqual(mismatch);
  });
  it("rejects bytes not matching the example grant hash", async () => {
    expect(await verifyDownloadedBytes(grant.sha256, bytes)).toEqual({
      ok: false,
      code: "CHECKSUM_MISMATCH",
    });
  });
});
