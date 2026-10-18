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

// Scope code redaction to token-exchange payloads, identified by sibling grant_type
// or code_verifier keys; a bare `code` such as `error.code` stays readable for logs.
function isTokenExchangePayload(obj: object): boolean {
  return Object.keys(obj).some((key) => {
    const normalized = key.toLowerCase();
    return normalized === "grant_type" || normalized === "code_verifier";
  });
}

export function redactAuthSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactAuthSecrets);
  if (value !== null && typeof value === "object") {
    const tokenExchange = isTokenExchangePayload(value);
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        SECRET_KEYS.has(k.toLowerCase()) || (tokenExchange && k.toLowerCase() === "code") ? REDACTED : redactAuthSecrets(v),
      ]),
    );
  }
  return value;
}
