import { createHash, randomBytes } from "node:crypto";

export interface Pkce {
  verifier: string;
  challenge: string;
  method: "S256";
}

const b64url = (buf: Buffer): string => buf.toString("base64url");

export function challengeFromVerifier(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

export function createPkce(): Pkce {
  // 32 random bytes -> 43 base64url chars, all RFC 7636 unreserved.
  const verifier = b64url(randomBytes(32));
  return { verifier, challenge: challengeFromVerifier(verifier), method: "S256" };
}

export function randomState(): string {
  return b64url(randomBytes(16));
}

export function randomNonce(): string {
  return b64url(randomBytes(16));
}
