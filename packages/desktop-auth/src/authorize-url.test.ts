import { describe, expect, it } from "vitest";
import { buildAuthorizeUrl } from "./authorize-url.js";

const base = {
  authorizationEndpoint: "https://idp.example.com/authorize",
  clientId: "client",
  redirectUri: "http://127.0.0.1:53682/callback",
  scopes: ["openid", "profile"],
  state: "st",
  nonce: "no",
  challenge: "ch",
};

describe("buildAuthorizeUrl", () => {
  it("sets the PKCE authorization code parameters", () => {
    const u = new URL(buildAuthorizeUrl(base));
    expect(u.origin + u.pathname).toBe(base.authorizationEndpoint);
    expect(u.searchParams.get("response_type")).toBe("code");
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    expect(u.searchParams.get("code_challenge")).toBe("ch");
    expect(u.searchParams.get("client_id")).toBe("client");
    expect(u.searchParams.get("redirect_uri")).toBe(base.redirectUri);
    expect(u.searchParams.get("scope")).toBe("openid profile");
    expect(u.searchParams.get("state")).toBe("st");
    expect(u.searchParams.get("nonce")).toBe("no");
  });

  it("rejects an http endpoint", () => {
    expect(() => buildAuthorizeUrl({ ...base, authorizationEndpoint: "http://idp.example.com/a" })).toThrow();
  });

  it.each([
    "http://localhost:1234/cb",
    "http://0.0.0.0:1234/cb",
    "https://127.0.0.1:1234/cb",
    "http://127.0.0.1/cb",
    "http://example.com:1234/cb",
    "not a url",
  ])("rejects redirect %s", (redirectUri) => {
    expect(() => buildAuthorizeUrl({ ...base, redirectUri })).toThrow();
  });
});
