import { createHmac, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { hashPayload } from "@mach-bim/bridge-core";
import { createIntentHashInput } from "./intent-hash.js";

const payload = { header: { "Idempotency-Key": "x" }, body: { providerKind: "anthropic", apiKey: "sk-SENTINEL-1" } };

describe("createIntentHashInput", () => {
  it("replaces apiKey with lowercase hex HMAC-SHA256 and leaves the rest intact", () => {
    const k = Buffer.alloc(32, 7);
    const hook = createIntentHashInput(() => k);
    const out = hook("shared.putProviderCredential", payload) as typeof payload;
    expect(out.body.apiKey).toBe(createHmac("sha256", k).update("sk-SENTINEL-1").digest("hex"));
    expect(out.body.apiKey).toMatch(/^[0-9a-f]{64}$/);
    expect(out.body.providerKind).toBe("anthropic");
    expect(payload.body.apiKey).toBe("sk-SENTINEL-1");
  });

  it("returns other methods unchanged", () => {
    const hook = createIntentHashInput(randomBytes);
    expect(hook("shared.saveSettings", payload)).toBe(payload);
  });

  it("never returns a non-string apiKey", () => {
    const hook = createIntentHashInput(randomBytes);
    const out = hook("shared.putProviderCredential", { body: { apiKey: { secret: "sk-SENTINEL-2" } } });
    expect(JSON.stringify(out)).not.toContain("sk-SENTINEL-2");
  });

  it("uses a random key per instance", () => {
    const a = createIntentHashInput(randomBytes)("shared.putProviderCredential", payload);
    const b = createIntentHashInput(randomBytes)("shared.putProviderCredential", payload);
    expect(hashPayload(a)).not.toBe(hashPayload(b));
    expect(JSON.stringify(a)).not.toContain("SENTINEL");
  });
});
