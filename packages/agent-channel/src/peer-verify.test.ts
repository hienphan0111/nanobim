import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type ExpectedPeer, type PeerInfo, computeImageBuildHash, verifyAgentPeer } from "./index.js";

const expected: ExpectedPeer = {
  sid: "S-1-5-21-1-2-3-1001",
  sessionId: 2,
  allowedImagePaths: ["c:\\program files\\mach\\agent.exe"],
  allowedSignerThumbprints: ["ABCDEF"],
  expectedBuildHash: "a".repeat(64),
};

const actual: PeerInfo = {
  signerThumbprint: "abcdef",
  sid: "S-1-5-21-1-2-3-1001",
  pid: 100,
  imagePath: "C:\\Program Files\\Mach\\agent.exe",
  buildHash: "a".repeat(64),
  sessionId: 2,
};

describe("verifyAgentPeer", () => {
  it("accepts a matching peer", () => {
    expect(verifyAgentPeer(actual, expected)).toEqual({ ok: true });
  });

  it.each([
    ["SID_MISMATCH", { sid: "S-1-5-21-9-9-9-1001" }],
    ["SESSION_MISMATCH", { sessionId: 3 }],
    ["IMAGE_PATH_NOT_ALLOWED", { imagePath: "C:\\Temp\\agent.exe" }],
    ["BUILD_HASH_MISMATCH", { declaredBuildHash: "b".repeat(64) }],
    ["BUILD_HASH_MISMATCH", { buildHash: "b".repeat(64) }],
  ] as const)("reports %s", (code, patch) => {
    expect(verifyAgentPeer({ ...actual, ...patch }, expected)).toEqual({ ok: false, reasons: [code] });
  });

  it("matches forward slashes and case-insensitively", () => {
    const peer = { ...actual, imagePath: "C:/Program Files/Mach/agent.exe" };
    expect(verifyAgentPeer(peer, expected)).toEqual({ ok: true });
  });

  it.each([
    "",
    "A".repeat(64),
    "g".repeat(64),
    "a".repeat(63),
    "a".repeat(65),
    `${"a".repeat(63)}\n`,
    `${"a".repeat(64)}\n`,
  ])("rejects malformed build hashes even when equal: %j", (buildHash) => {
    expect(
      verifyAgentPeer(
        { ...actual, buildHash },
        { ...expected, expectedBuildHash: buildHash },
      ),
    ).toEqual({ ok: false, reasons: ["BUILD_HASH_MISMATCH"] });
  });

  it("does not normalize build hash case", () => {
    expect(verifyAgentPeer({ ...actual, buildHash: "A".repeat(64) }, expected)).toEqual({
      ok: false,
      reasons: ["BUILD_HASH_MISMATCH"],
    });
  });

  it("rejects UNC paths even when allowlisted", () => {
    const unc = "\\\\server\\share\\agent.exe";
    const result = verifyAgentPeer(
      { ...actual, imagePath: unc },
      { ...expected, allowedImagePaths: [unc] },
    );
    expect(result).toEqual({ ok: false, reasons: ["IMAGE_PATH_NOT_ALLOWED"] });
    const slashes = verifyAgentPeer(
      { ...actual, imagePath: "//server/share/agent.exe" },
      { ...expected, allowedImagePaths: ["//server/share/agent.exe"] },
    );
    expect(slashes).toEqual({ ok: false, reasons: ["IMAGE_PATH_NOT_ALLOWED"] });
  });

  it("rejects relative paths even when allowlisted", () => {
    const result = verifyAgentPeer(
      { ...actual, imagePath: "agent.exe" },
      { ...expected, allowedImagePaths: ["agent.exe"] },
    );
    expect(result).toEqual({ ok: false, reasons: ["IMAGE_PATH_NOT_ALLOWED"] });
  });

  it("rejects Session 0", () => {
    const result = verifyAgentPeer({ ...actual, sessionId: 0 }, { ...expected, sessionId: 0 });
    expect(result).toEqual({ ok: false, reasons: ["SESSION_ZERO"] });
  });

  it("reports both zero and mismatch when peer is in session 0", () => {
    const result = verifyAgentPeer({ ...actual, sessionId: 0 }, expected);
    expect(result).toEqual({ ok: false, reasons: ["SESSION_ZERO", "SESSION_MISMATCH"] });
  });

  it("enforces the signer allowlist", () => {
    expect(verifyAgentPeer({ ...actual, signerThumbprint: undefined }, expected)).toEqual({
      ok: false,
      reasons: ["SIGNER_NOT_ALLOWED"],
    });
    expect(verifyAgentPeer({ ...actual, signerThumbprint: "000000" }, expected)).toEqual({
      ok: false,
      reasons: ["SIGNER_NOT_ALLOWED"],
    });
  });

  it("fails closed with PEER_CONFIG_INVALID on an empty signer allowlist", () => {
    expect(verifyAgentPeer(actual, { ...expected, allowedSignerThumbprints: [] })).toEqual({
      ok: false,
      reasons: ["PEER_CONFIG_INVALID"],
    });
  });

  it("computes the build hash from the image file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "peer-"));
    const file = join(dir, "agent.exe");
    writeFileSync(file, "abc");
    expect(await computeImageBuildHash(file)).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("collects all failures", () => {
    const result = verifyAgentPeer(
      { ...actual, sid: "S-1-5-18", sessionId: 0, imagePath: "x", buildHash: "c".repeat(64) },
      { ...expected, allowedSignerThumbprints: ["AA"] },
    );
    expect(result).toEqual({
      ok: false,
      reasons: [
        "SID_MISMATCH",
        "SESSION_ZERO",
        "SESSION_MISMATCH",
        "IMAGE_PATH_NOT_ALLOWED",
        "SIGNER_NOT_ALLOWED",
        "BUILD_HASH_MISMATCH",
      ],
    });
  });
});
