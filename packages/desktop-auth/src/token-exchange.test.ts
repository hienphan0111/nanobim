import { describe, expect, it } from "vitest";
import { authMessages } from "./messages.js";
import {
  buildTokenRequest,
  checkIdTokenClaims,
  exchangeCode,
  TokenExchangeError,
  type TokenFetch,
} from "./token-exchange.js";

const SECRET_CODE = "auth-code-SECRET";
const SECRET_VERIFIER = "verifier-SECRET";
const params = {
  tokenEndpoint: "https://idp.example.com/token",
  clientId: "client",
  code: SECRET_CODE,
  redirectUri: "http://127.0.0.1:53682/callback",
  codeVerifier: SECRET_VERIFIER,
};

const reply = (status: number, body: string): TokenFetch => async () => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => body,
});

const goodBody = {
  access_token: "access-token-SECRET",
  refresh_token: "refresh-token-SECRET",
  id_token: "id-token-SECRET",
  expires_in: 3600,
  token_type: "bearer",
};

describe("buildTokenRequest", () => {
  it("builds a form-urlencoded POST with verifier and exact redirect_uri", () => {
    const req = buildTokenRequest(params);
    expect(req.method).toBe("POST");
    expect(req.url).toBe(params.tokenEndpoint);
    expect(req.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    const body = new URLSearchParams(req.body);
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("code_verifier")).toBe(SECRET_VERIFIER);
    expect(body.get("redirect_uri")).toBe(params.redirectUri);
    expect(body.get("code")).toBe(SECRET_CODE);
    expect(body.get("client_id")).toBe("client");
  });

  it("rejects an http or invalid token endpoint", () => {
    for (const tokenEndpoint of ["http://idp.example.com/token", "nope"]) {
      expect(() => buildTokenRequest({ ...params, tokenEndpoint })).toThrow(TokenExchangeError);
    }
  });
});

describe("exchangeCode", () => {
  const req = buildTokenRequest(params);

  it("returns a typed TokenSet with expiresAt from the injected clock", async () => {
    const set = await exchangeCode(req, reply(200, JSON.stringify(goodBody)), () => 1_000);
    expect(set).toEqual({
      accessToken: goodBody.access_token,
      refreshToken: goodBody.refresh_token,
      idToken: goodBody.id_token,
      tokenType: "Bearer",
      expiresAt: 1_000 + 3_600_000,
    });
  });

  it("forwards the request with redirects disabled to protect the code and verifier", async () => {
    const fetchFn: TokenFetch = async (url, init) => {
      expect(url).toBe(req.url);
      expect(init).toEqual({ method: req.method, headers: req.headers, body: req.body, redirect: "error" });
      return reply(200, JSON.stringify(goodBody))(url, init);
    };
    await exchangeCode(req, fetchFn, () => 0);
  });

  it("uses the shared default-locale error catalog", () => {
    for (const code of ["TOKEN_ENDPOINT_ERROR", "INVALID_TOKEN_RESPONSE", "ID_TOKEN_CLAIM_INVALID"] as const) {
      expect(new TokenExchangeError(code).message).toBe(authMessages[code]);
    }
  });

  it("allows a missing refresh_token", async () => {
    const { refresh_token: _omit, ...rest } = goodBody;
    const set = await exchangeCode(req, reply(200, JSON.stringify(rest)), () => 0);
    expect(set.refreshToken).toBeUndefined();
  });

  it.each([
    ["non-2xx", reply(400, JSON.stringify({ ...goodBody, detail: SECRET_CODE })), "TOKEN_ENDPOINT_ERROR"],
    [
      "network failure",
      async () => {
        throw new Error(`boom ${SECRET_VERIFIER}`);
      },
      "TOKEN_ENDPOINT_ERROR",
    ],
    ["malformed json", reply(200, `not json ${SECRET_CODE}`), "INVALID_TOKEN_RESPONSE"],
    ["non-bearer", reply(200, JSON.stringify({ ...goodBody, token_type: "mac" })), "INVALID_TOKEN_RESPONSE"],
    ["missing id_token", reply(200, JSON.stringify({ ...goodBody, id_token: undefined })), "INVALID_TOKEN_RESPONSE"],
    ["bad expires_in", reply(200, JSON.stringify({ ...goodBody, expires_in: "soon" })), "INVALID_TOKEN_RESPONSE"],
    ["overflowing expires_in", reply(200, JSON.stringify({ ...goodBody, expires_in: Number.MAX_VALUE })), "INVALID_TOKEN_RESPONSE"],
  ])("%s -> typed error without secrets", async (_n, fetchFn, code) => {
    const err = await exchangeCode(req, fetchFn, () => 0).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TokenExchangeError);
    expect((err as TokenExchangeError).code).toBe(code);
    const text = `${(err as Error).message}\n${(err as Error).stack ?? ""}`;
    for (const secret of [SECRET_CODE, SECRET_VERIFIER, goodBody.access_token, goodBody.refresh_token, goodBody.id_token]) {
      expect(text).not.toContain(secret);
    }
  });
});

describe("checkIdTokenClaims", () => {
  const nowSec = 1_800_000_000;
  const expected = { issuer: "https://idp.example.com", clientId: "client", nonce: "n1", now: nowSec * 1000 };
  const claims = { iss: expected.issuer, aud: "client", nonce: "n1", iat: nowSec - 10, exp: nowSec + 300 };
  const token = (c: Record<string, unknown>) =>
    `h.${Buffer.from(JSON.stringify(c)).toString("base64url")}.sig`;
  const codeOf = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      return (e as TokenExchangeError).code;
    }
    return undefined;
  };

  it("accepts valid claims, with aud as string or array", () => {
    expect(checkIdTokenClaims(token(claims), expected).nonce).toBe("n1");
    expect(() => checkIdTokenClaims(token({ ...claims, aud: ["x", "client"], azp: "client" }), expected)).not.toThrow();
    expect(() => checkIdTokenClaims(token({ ...claims, azp: "client" }), expected)).not.toThrow();
  });

  it.each([
    ["nonce", { nonce: "other" }],
    ["aud", { aud: "other" }],
    ["aud array", { aud: ["a", "b"] }],
    ["aud array without azp", { aud: ["client", "other"] }],
    ["aud string with foreign azp", { aud: "client", azp: "attacker" }],
    ["aud array with foreign azp", { aud: ["client", "other"], azp: "attacker" }],
    ["mixed aud array", { aud: ["client", 123] }],
    ["invalid sub type", { sub: 123 }],
    ["iss", { iss: "https://evil.example.com" }],
    ["expired", { exp: nowSec - 61 }],
    ["future iat", { iat: nowSec + 61 }],
    ["missing exp", { exp: undefined }],
    ["missing iat", { iat: undefined }],
  ])("rejects bad %s", (_n, patch) => {
    expect(codeOf(() => checkIdTokenClaims(token({ ...claims, ...patch }), expected))).toBe("ID_TOKEN_CLAIM_INVALID");
  });

  it.each([
    { now: NaN },
    { now: Infinity },
    { skewSec: NaN },
    { skewSec: Infinity },
    { skewSec: -1 },
  ])("rejects invalid time expectations %j", (patch) => {
    expect(codeOf(() => checkIdTokenClaims(token(claims), { ...expected, ...patch }))).toBe("ID_TOKEN_CLAIM_INVALID");
  });

  it("tolerates expiry within skew and honours custom skew", () => {
    const c = token({ ...claims, exp: nowSec - 30 });
    expect(() => checkIdTokenClaims(c, expected)).not.toThrow();
    expect(codeOf(() => checkIdTokenClaims(c, { ...expected, skewSec: 10 }))).toBe("ID_TOKEN_CLAIM_INVALID");
  });

  it("rejects malformed tokens without echoing them", () => {
    for (const bad of ["garbage", "a.!!.c", `a.${Buffer.from("[1]").toString("base64url")}.c`]) {
      const err = (() => {
        try {
          checkIdTokenClaims(bad, expected);
        } catch (e) {
          return e as TokenExchangeError;
        }
      })();
      expect(err?.code).toBe("ID_TOKEN_CLAIM_INVALID");
      expect(err?.message).not.toContain(bad);
    }
  });
});
