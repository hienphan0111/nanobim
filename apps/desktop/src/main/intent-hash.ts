import { createHmac } from "node:crypto";
import type { BridgeMethod } from "@mach-bim/contracts/src/generated/bridge-registry.js";

const PROVIDER_CREDENTIAL_METHOD = "shared.putProviderCredential" satisfies BridgeMethod;
/** Stands in for an `apiKey` that is not a string; the raw value never leaves the hook. */
const NON_STRING_MARKER = "[non-string apiKey]";

/**
 * Builds the `intentHashInput` hook for the dispatcher. The provider API key is replaced by
 * HMAC-SHA256(k, apiKey) so the persisted payload hash is not an offline oracle for the key.
 * `k` is random per instance, held only in this closure and never persisted.
 */
export function createIntentHashInput(randomBytes: (size: number) => Uint8Array): (method: BridgeMethod, payload: unknown) => unknown {
  const k = Buffer.from(randomBytes(32));
  return (method, payload) => {
    if (method !== PROVIDER_CREDENTIAL_METHOD) return payload;
    if (typeof payload !== "object" || payload === null) return payload;
    const body = (payload as Record<string, unknown>)["body"];
    if (typeof body !== "object" || body === null || !("apiKey" in body)) return payload;
    const apiKey = (body as Record<string, unknown>)["apiKey"];
    const replaced = typeof apiKey === "string" ? createHmac("sha256", k).update(apiKey, "utf8").digest("hex") : NON_STRING_MARKER;
    return { ...payload, body: { ...body, apiKey: replaced } };
  };
}
