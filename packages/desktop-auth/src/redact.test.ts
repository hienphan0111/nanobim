import { describe, expect, it } from "vitest";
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

  it("does not mutate the input", () => {
    const input = { access_token: "x" };
    redactAuthSecrets(input);
    expect(input.access_token).toBe("x");
  });
});
