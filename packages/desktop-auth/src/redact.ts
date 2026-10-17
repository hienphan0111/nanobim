const SECRET_KEYS = new Set([
  "code_verifier",
  "verifier", // createPkce uses this name before token exchange.
  "access_token",
  "refresh_token",
  "id_token",
  "code",
  "client_secret",
  "credential", // device credential value or wrapper object.
  "token",
]);

export const REDACTED = "[REDACTED]";

export function redactAuthSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactAuthSecrets);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, SECRET_KEYS.has(k) ? REDACTED : redactAuthSecrets(v)]),
    );
  }
  return value;
}
