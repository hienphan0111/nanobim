import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CONTRACTS_DIR, validate } from "./index.js";

const SAMPLE_KEY = "sk-test-0000000000000000000000000000";
const example = (name: string): Record<string, unknown> =>
  JSON.parse(
    readFileSync(join(CONTRACTS_DIR, "examples", `${name}.json`), "utf8"),
  ) as Record<string, unknown>;

interface BridgeEntry {
  method: string;
  resultSchema: unknown;
}
const bridge = JSON.parse(
  readFileSync(join(CONTRACTS_DIR, "desktop-bridge.bundled.json"), "utf8"),
) as {
  entries: BridgeEntry[];
};

describe("provider-credential-put", () => {
  it("accepts the example and rejects unknown kind, empty or oversized key, extra fields", () => {
    const req = example("provider-credential-put");
    expect(validate("provider-credential-put", req)).toEqual({ ok: true });
    expect(
      validate("provider-credential-put", { ...req, providerKind: "gemini" })
        .ok,
    ).toBe(false);
    expect(validate("provider-credential-put", { ...req, apiKey: "" }).ok).toBe(
      false,
    );
    expect(
      validate("provider-credential-put", { ...req, apiKey: "k".repeat(4097) })
        .ok,
    ).toBe(false);
    expect(validate("provider-credential-put", { ...req, extra: 1 }).ok).toBe(
      false,
    );
  });
});

describe("provider-credential-ref", () => {
  it("accepts the example and rejects any key material property", () => {
    const ref = example("provider-credential-ref");
    expect(validate("provider-credential-ref", ref)).toEqual({ ok: true });
    for (const extra of [
      { apiKey: SAMPLE_KEY },
      { last4: "0000" },
      { keyHash: "a" },
      { prefix: "sk-" },
    ]) {
      expect(validate("provider-credential-ref", { ...ref, ...extra }).ok).toBe(
        false,
      );
    }
  });
});

describe("bridge method shared.putProviderCredential", () => {
  const entry = bridge.entries.find(
    (e) => e.method === "shared.putProviderCredential",
  );

  it("returns only the credential ref", () => {
    expect(entry).toBeDefined();
    expect(
      Object.keys(
        (entry?.resultSchema as { properties: object }).properties,
      ).sort(),
    ).toEqual(["createdAt", "credentialRef", "providerKind"]);
  });
});

describe("sample key never leaks", () => {
  // The sample key may appear only inside the putProviderCredential request body.
  const yamlText = (file: string): string =>
    readFileSync(join(CONTRACTS_DIR, file), "utf8");

  it.each(["openapi.yaml", "openapi.bundled.yaml"])(
    "keeps the key out of every response in %s",
    (file) => {
      const text = yamlText(file);
      const start = text.indexOf("      operationId: putProviderCredential");
      const body = text.indexOf("      requestBody:", start);
      const end = text.indexOf("\n  /", start);
      expect(text.split(SAMPLE_KEY)).toHaveLength(2);
      expect(text.indexOf(SAMPLE_KEY)).toBeGreaterThan(body);
      expect(text.indexOf(SAMPLE_KEY)).toBeLessThan(end);
      expect(JSON.stringify(example("provider-credential-ref"))).not.toContain(
        "sk-",
      );
    },
  );

  it.each(["openapi.yaml", "openapi.bundled.yaml"])(
    "has no apiKey/token/secret/credential property in any response or error example in %s",
    (file) => {
      const text = yamlText(file);
      const start = text.indexOf("      operationId: putProviderCredential");
      const responses = text.slice(
        text.indexOf("      responses:", start),
        text.indexOf("      requestBody:", start),
      );
      expect(responses).toContain("examples:");
      expect(
        responses.match(/^\s+(apikey|token|secret|credential):/gim),
      ).toBeNull();
    },
  );

  it("appears in no example other than the request example", () => {
    const dir = join(CONTRACTS_DIR, "examples");
    const hits = readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => e.name)
      .filter((f) => readFileSync(join(dir, f), "utf8").includes("sk-test-"));
    expect(hits).toEqual(["provider-credential-put.json"]);
  });

  it("has no apiKey/token/secret/credential property in any bridge result schema", () => {
    const forbidden = new Set(["apikey", "token", "secret", "credential"]);
    const names: string[] = [];
    const walk = (n: unknown): void => {
      if (Array.isArray(n)) n.forEach(walk);
      else if (typeof n === "object" && n !== null) {
        for (const [k, v] of Object.entries(n)) {
          if (k === "properties" && typeof v === "object" && v !== null)
            names.push(...Object.keys(v));
          walk(v);
        }
      }
    };
    for (const e of bridge.entries) walk(e.resultSchema);
    expect(names.filter((n) => forbidden.has(n.toLowerCase()))).toEqual([]);
  });
});
