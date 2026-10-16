const SECRET_KEYS = new Set([
  "code_verifier",
  "access_token",
  "refresh_token",
  "id_token",
  "code",
  "client_secret",
]);

export const REDACTED = "[REDACTED]";

export function redactAuthSecrets<T>(value: T): T {
  return redact(value) as T;
}

function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, SECRET_KEYS.has(k) ? REDACTED : redact(v)]),
    );
  }
  return value;
}
