import { describe, expect, it } from "vitest";
import { challengeFromVerifier, createPkce, randomNonce, randomState } from "./pkce.js";

describe("pkce", () => {
  it("matches the RFC 7636 Appendix B vector", () => {
    expect(challengeFromVerifier("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });

  it("creates a valid verifier and S256 challenge", () => {
    const { verifier, challenge, method } = createPkce();
    expect(method).toBe("S256");
    expect(verifier).toMatch(/^[A-Za-z0-9\-._~]{43,128}$/);
    expect(challenge).toBe(challengeFromVerifier(verifier));
    expect(challenge).not.toContain("=");
  });

  it("creates unique state and nonce with at least 128 bits", () => {
    for (const f of [randomState, randomNonce]) {
      const a = f();
      expect(a).toMatch(/^[A-Za-z0-9_-]{22,}$/);
      expect(f()).not.toBe(a);
    }
  });
});
