import { describe, expect, it } from "vitest";
import { createPkce } from "./pkce.js";
import { redactAuthSecrets } from "./redact.js";

describe("redactAuthSecrets", () => {
  it("redacts nested secrets and keeps other fields", () => {
    const input = {
      user: "a",
      body: { access_token: "x", refresh_token: "y", list: [{ id_token: "z", code: "c", keep: 1 }] },
      code_verifier: "v",
      client_secret: "s",
    };
    expect(redactAuthSecrets(input)).toEqual({
      user: "a",
      body: {
        access_token: "[REDACTED]",
        refresh_token: "[REDACTED]",
        list: [{ id_token: "[REDACTED]", code: "[REDACTED]", keep: 1 }],
      },
      code_verifier: "[REDACTED]",
      client_secret: "[REDACTED]",
    });
  });

  it("redacts the verifier returned by createPkce, including nested PKCE objects", () => {
    const pkce = createPkce();
    const result = redactAuthSecrets({ attempts: [pkce] });
    expect(result).toEqual({
      attempts: [{ verifier: "[REDACTED]", challenge: pkce.challenge, method: "S256" }],
    });
    expect(JSON.stringify(result)).not.toContain(pkce.verifier);
    expect(pkce.verifier).not.toBe("[REDACTED]");
  });

  it("does not mutate the input", () => {
    const input = { access_token: "x" };
    redactAuthSecrets(input);
    expect(input.access_token).toBe("x");
  });
});
