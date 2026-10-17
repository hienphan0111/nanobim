export type TokenErrorCode = "TOKEN_ENDPOINT_ERROR" | "INVALID_TOKEN_RESPONSE" | "ID_TOKEN_CLAIM_INVALID";

const tokenErrorMessages: Record<TokenErrorCode, string> = {
  TOKEN_ENDPOINT_ERROR: "Token endpoint request failed",
  INVALID_TOKEN_RESPONSE: "Token endpoint returned an invalid response",
  ID_TOKEN_CLAIM_INVALID: "ID token claims are invalid",
};

// Messages are fixed text: they must never embed codes, verifiers or tokens.
export class TokenExchangeError extends Error {
  readonly code: TokenErrorCode;
  constructor(code: TokenErrorCode, detail?: string) {
    super(detail === undefined ? tokenErrorMessages[code] : `${tokenErrorMessages[code]}: ${detail}`);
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
    throw new Error("tokenEndpoint is not a valid URL");
  }
  if (endpoint.protocol !== "https:") {
    throw new Error("tokenEndpoint must use https:");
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

export interface TokenSet {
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
  init: { method: "POST"; headers: Record<string, string>; body: string },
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
): Promise<TokenSet> {
  let res: TokenResponse;
  let text: string;
  try {
    res = await fetchFn(req.url, { method: req.method, headers: req.headers, body: req.body });
    text = await res.text();
  } catch {
    throw new TokenExchangeError("TOKEN_ENDPOINT_ERROR");
  }
  if (!res.ok) {
    throw new TokenExchangeError("TOKEN_ENDPOINT_ERROR", `status ${res.status}`);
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

  return {
    accessToken: access_token,
    ...(refresh_token === undefined ? {} : { refreshToken: refresh_token }),
    idToken: id_token,
    tokenType: "Bearer",
    expiresAt: now() + expires_in * 1000,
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

function invalid(detail: string): TokenExchangeError {
  return new TokenExchangeError("ID_TOKEN_CLAIM_INVALID", detail);
}

function decodePayload(idToken: string): Record<string, unknown> {
  const parts = idToken.split(".");
  if (parts.length !== 3 || parts[1] === "" || !/^[A-Za-z0-9_-]+$/.test(parts[1] ?? "")) {
    throw invalid("malformed token");
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.from(parts[1] ?? "", "base64url").toString("utf8"));
    if (!isRecord(parsed)) throw new Error();
    return parsed;
  } catch {
    throw invalid("malformed payload");
  }
}

/** Checks claims only; the signature is NOT verified (IdP not locked, DEC2-04). */
export function checkIdTokenClaims(idToken: string, expected: IdTokenExpectations): IdTokenClaims {
  const claims = decodePayload(idToken);
  const skewSec = expected.skewSec ?? 60;
  const nowSec = expected.now / 1000;

  if (claims.iss !== expected.issuer) throw invalid("iss mismatch");
  const aud = claims.aud;
  const audOk = typeof aud === "string" ? aud === expected.clientId : Array.isArray(aud) && aud.includes(expected.clientId);
  if (!audOk) throw invalid("aud mismatch");
  if (claims.nonce !== expected.nonce) throw invalid("nonce mismatch");

  const { exp, iat } = claims;
  if (typeof exp !== "number" || !Number.isFinite(exp)) throw invalid("exp missing");
  if (typeof iat !== "number" || !Number.isFinite(iat)) throw invalid("iat missing");
  if (exp + skewSec <= nowSec) throw invalid("token expired");
  if (iat - skewSec > nowSec) throw invalid("iat in the future");

  return claims as IdTokenClaims;
}
