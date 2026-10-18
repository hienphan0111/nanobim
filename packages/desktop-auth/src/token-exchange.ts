import { authMessages } from "./messages.js";

export type TokenErrorCode = "TOKEN_ENDPOINT_ERROR" | "INVALID_TOKEN_RESPONSE" | "ID_TOKEN_CLAIM_INVALID";

// Messages are fixed text: they must never embed codes, verifiers or tokens.
export class TokenExchangeError extends Error {
  readonly code: TokenErrorCode;
  constructor(code: TokenErrorCode) {
    super(authMessages[code]);
    this.name = "TokenExchangeError";
    this.code = code;
  }
}

export interface TokenRequestParams {
  tokenEndpoint: string;
  clientId: string;
  code: string;
  redirectUri: string;
  codeVerifier: string;
}

export interface TokenRequest {
  url: string;
  method: "POST";
  headers: Record<string, string>;
  body: string;
}

export function buildTokenRequest(params: TokenRequestParams): TokenRequest {
  let endpoint: URL;
  try {
    endpoint = new URL(params.tokenEndpoint);
  } catch {
    throw new TokenExchangeError("TOKEN_ENDPOINT_ERROR");
  }
  if (endpoint.protocol !== "https:") {
    throw new TokenExchangeError("TOKEN_ENDPOINT_ERROR");
  }
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: params.clientId,
    code: params.code,
    redirect_uri: params.redirectUri,
    code_verifier: params.codeVerifier,
  });
  return {
    url: endpoint.toString(),
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: body.toString(),
  };
}

export interface ExchangedTokenSet {
  accessToken: string;
  refreshToken?: string;
  idToken: string;
  tokenType: "Bearer";
  expiresAt: number;
}

export interface TokenResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

export type TokenFetch = (
  url: string,
  init: { method: "POST"; headers: Record<string, string>; body: string; redirect: "error" },
) => Promise<TokenResponse>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

export async function exchangeCode(
  req: TokenRequest,
  fetchFn: TokenFetch,
  now: () => number = Date.now,
): Promise<ExchangedTokenSet> {
  let res: TokenResponse;
  let text: string;
  try {
    // A redirect must never forward the authorization code and verifier to another endpoint.
    res = await fetchFn(req.url, { method: req.method, headers: req.headers, body: req.body, redirect: "error" });
    text = await res.text();
  } catch {
    throw new TokenExchangeError("TOKEN_ENDPOINT_ERROR");
  }
  if (!res.ok) {
    throw new TokenExchangeError("TOKEN_ENDPOINT_ERROR");
  }

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new TokenExchangeError("INVALID_TOKEN_RESPONSE");
  }
  if (!isRecord(json)) throw new TokenExchangeError("INVALID_TOKEN_RESPONSE");

  const { access_token, refresh_token, id_token, expires_in, token_type } = json;
  if (
    !nonEmptyString(access_token) ||
    !nonEmptyString(id_token) ||
    typeof token_type !== "string" ||
    token_type.toLowerCase() !== "bearer" ||
    typeof expires_in !== "number" ||
    !Number.isFinite(expires_in) ||
    expires_in <= 0 ||
    (refresh_token !== undefined && !nonEmptyString(refresh_token))
  ) {
    throw new TokenExchangeError("INVALID_TOKEN_RESPONSE");
  }

  const expiresAt = now() + expires_in * 1000;
  if (!Number.isFinite(expiresAt)) throw new TokenExchangeError("INVALID_TOKEN_RESPONSE");

  return {
    accessToken: access_token,
    ...(refresh_token === undefined ? {} : { refreshToken: refresh_token }),
    idToken: id_token,
    tokenType: "Bearer",
    expiresAt,
  };
}

export interface IdTokenExpectations {
  issuer: string;
  clientId: string;
  nonce: string;
  /** Current time in epoch milliseconds. */
  now: number;
  skewSec?: number;
}

export interface IdTokenClaims {
  iss: string;
  aud: string | string[];
  nonce: string;
  exp: number;
  iat: number;
  sub?: string;
  [claim: string]: unknown;
}

function invalid(): TokenExchangeError {
  return new TokenExchangeError("ID_TOKEN_CLAIM_INVALID");
}

function decodePayload(idToken: string): Record<string, unknown> {
  const parts = idToken.split(".");
  if (parts.length !== 3 || parts[1] === "" || !/^[A-Za-z0-9_-]+$/.test(parts[1] ?? "")) {
    throw invalid();
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.from(parts[1] ?? "", "base64url").toString("utf8"));
    if (!isRecord(parsed)) throw new Error();
    return parsed;
  } catch {
    throw invalid();
  }
}

/** Checks claims only; the signature is NOT verified (IdP not locked, DEC2-04). */
export function checkIdTokenClaims(idToken: string, expected: IdTokenExpectations): IdTokenClaims {
  const claims = decodePayload(idToken);
  const skewSec = expected.skewSec ?? 60;
  const nowSec = expected.now / 1000;

  if (!Number.isFinite(nowSec) || !Number.isFinite(skewSec) || skewSec < 0) throw invalid();

  const { iss, aud, nonce, exp, iat, sub } = claims;
  if (typeof iss !== "string" || iss !== expected.issuer) throw invalid();
  if (typeof aud !== "string" && !(Array.isArray(aud) && aud.every((value: unknown) => typeof value === "string"))) {
    throw invalid();
  }
  if (typeof aud === "string" ? aud !== expected.clientId : !aud.includes(expected.clientId)) throw invalid();
  // OIDC Core 3.1.3.7: azp is required when aud has several values, and must be our client id.
  // Signature is still unverified (DEC2-04), so these checks are not proof of authenticity.
  const { azp } = claims;
  if (azp !== undefined && azp !== expected.clientId) throw invalid();
  if (Array.isArray(aud) && azp === undefined) throw invalid();
  if (typeof nonce !== "string" || nonce !== expected.nonce) throw invalid();
  if (sub !== undefined && typeof sub !== "string") throw invalid();
  if (typeof exp !== "number" || !Number.isFinite(exp)) throw invalid();
  if (typeof iat !== "number" || !Number.isFinite(iat)) throw invalid();
  if (exp + skewSec <= nowSec) throw invalid();
  if (iat - skewSec > nowSec) throw invalid();

  return { ...claims, iss, aud, nonce, exp, iat, ...(sub === undefined ? {} : { sub }) };
}
