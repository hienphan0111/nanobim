import { describe, expect, it } from "vitest";
import { createPkce } from "./pkce.js";
import { redactAuthSecrets } from "./redact.js";

describe("redactAuthSecrets", () => {
  it("redacts nested secrets and keeps other fields", () => {
    const input = {
      user: "a",
      body: { access_token: "x", refresh_token: "y", list: [{ id_token: "z", code: "c", grant_type: "authorization_code", keep: 1 }] },
      code_verifier: "v",
      client_secret: "s",
    };
    expect(redactAuthSecrets(input)).toEqual({
      user: "a",
      body: {
        access_token: "[REDACTED]",
        refresh_token: "[REDACTED]",
        list: [{ id_token: "[REDACTED]", code: "[REDACTED]", grant_type: "authorization_code", keep: 1 }],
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

  it("redacts header keys case-insensitively", () => {
    expect(redactAuthSecrets({ headers: { Authorization: "Bearer x", "Set-Cookie": "a=b", Cookie: "c" } })).toEqual({
      headers: { Authorization: "[REDACTED]", "Set-Cookie": "[REDACTED]", Cookie: "[REDACTED]" },
    });
  });

  it("keeps error.code readable", () => {
    expect(redactAuthSecrets({ error: { code: "E1" } })).toEqual({ error: { code: "E1" } });
  });

  it.each([
    ["grant_type", "authorization_code"],
    ["GRANT_TYPE", "authorization_code"],
    ["code_verifier", "v"],
    ["CODE_VERIFIER", "v"],
  ])("redacts mixed-case code beside %s without redacting nested error codes", (key, value) => {
    expect(redactAuthSecrets({
      body: { [key]: value, Code: "secret", error: { Code: "E1" } },
      Code: "E2",
    })).toEqual({
      body: {
        [key]: key.toLowerCase() === "code_verifier" ? "[REDACTED]" : value,
        Code: "[REDACTED]",
        error: { Code: "E1" },
      },
      Code: "E2",
    });
  });

  it("does not mutate the input", () => {
    const input = { access_token: "x" };
    redactAuthSecrets(input);
    expect(input.access_token).toBe("x");
  });
});
