import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

export interface PeerInfo {
  sid: string;
  pid: number;
  imagePath: string;
  signerThumbprint?: string;
  /** SHA-256 of the image file, computed by main (see computeImageBuildHash), never peer-supplied. */
  buildHash: string;
  /** Hash the peer claims for itself; informational only, but a difference rejects the peer. */
  declaredBuildHash?: string;
  sessionId: number;
}

export interface ExpectedPeer {
  sid: string;
  sessionId: number;
  allowedImagePaths: string[];
  allowedSignerThumbprints: string[];
  expectedBuildHash: string;
}

export type PeerRejectCode =
  | "SID_MISMATCH"
  | "SESSION_ZERO"
  | "SESSION_MISMATCH"
  | "IMAGE_PATH_NOT_ALLOWED"
  | "PEER_CONFIG_INVALID"
  | "SIGNER_NOT_ALLOWED"
  | "BUILD_HASH_MISMATCH";

export type PeerVerdict = { ok: true } | { ok: false; reasons: PeerRejectCode[] };

const DRIVE_ABSOLUTE = /^[A-Za-z]:\\/;
const SHA256_HEX_LENGTH = 64;
const NON_LOWERCASE_HEX = /[^a-f0-9]/;

/** Returns a lowercase backslash path, or null for UNC, device or relative paths. */
function normalizeImagePath(path: string): string | null {
  const normalized = path.replaceAll("/", "\\");
  if (normalized.startsWith("\\\\")) return null;
  if (!DRIVE_ABSOLUTE.test(normalized)) return null;
  return normalized.toLowerCase();
}

function isImagePathAllowed(actual: string, allowed: readonly string[]): boolean {
  const target = normalizeImagePath(actual);
  if (target === null) return false;
  return allowed.some((entry) => normalizeImagePath(entry) === target);
}

export function verifyAgentPeer(actual: PeerInfo, expected: ExpectedPeer): PeerVerdict {
  const reasons: PeerRejectCode[] = [];

  if (actual.sid !== expected.sid) reasons.push("SID_MISMATCH");
  if (actual.sessionId === 0) reasons.push("SESSION_ZERO");
  if (actual.sessionId !== expected.sessionId) reasons.push("SESSION_MISMATCH");
  if (!isImagePathAllowed(actual.imagePath, expected.allowedImagePaths)) {
    reasons.push("IMAGE_PATH_NOT_ALLOWED");
  }
  if (expected.allowedSignerThumbprints.length === 0) {
    reasons.push("PEER_CONFIG_INVALID");
  } else {
    const thumbprint = actual.signerThumbprint?.toLowerCase();
    const allowed = expected.allowedSignerThumbprints.some((t) => t.toLowerCase() === thumbprint);
    if (!allowed) reasons.push("SIGNER_NOT_ALLOWED");
  }
  if (
    actual.buildHash.length !== SHA256_HEX_LENGTH ||
    NON_LOWERCASE_HEX.test(actual.buildHash) ||
    actual.buildHash !== expected.expectedBuildHash ||
    (actual.declaredBuildHash !== undefined && actual.declaredBuildHash !== actual.buildHash)
  ) {
    reasons.push("BUILD_HASH_MISMATCH");
  }

  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}

/** Lowercase hex SHA-256 of the peer's image file, streamed. Main must compute this itself. */
export async function computeImageBuildHash(imagePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(imagePath)) hash.update(chunk);
  return hash.digest("hex");
}
