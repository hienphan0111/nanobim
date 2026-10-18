const SECRET_KEYS = new Set([
  "code_verifier",
  "verifier", // createPkce uses this name before token exchange.
  "access_token",
  "refresh_token",
  "id_token",
  "client_secret",
  "credential", // device credential value or wrapper object.
  "token",
  "authorization",
  "cookie",
  "set-cookie",
]);

export const REDACTED = "[REDACTED]";

// The authorization code is only secret in the token-exchange request payload (grant_type
// sits beside it); a bare `code` such as `error.code` must stay readable for logs.
function isTokenExchangePayload(obj: object): boolean {
  return "grant_type" in obj || "code_verifier" in obj;
}

export function redactAuthSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactAuthSecrets);
  if (value !== null && typeof value === "object") {
    const tokenExchange = isTokenExchangePayload(value);
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        SECRET_KEYS.has(k.toLowerCase()) || (tokenExchange && k === "code") ? REDACTED : redactAuthSecrets(v),
      ]),
    );
  }
  return value;
}
