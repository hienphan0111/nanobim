import { readFileSync } from "node:fs";
import { validate } from "@mach-bim/contracts";
import { describe, expect, it } from "vitest";
import {
  buildProviderConnectionTestPayload,
  buildSaveProviderSettingsPayload,
  readProviderSettings,
} from "./index.js";

const scopeId = "00000000-0000-4000-8000-000000000101";
const hash = "a".repeat(64);
const save = (input: Parameters<typeof buildSaveProviderSettingsPayload>[0]["input"], ifMatch = '"3"') =>
  buildSaveProviderSettingsPayload({ scopeId, ifMatch, input });

describe("provider settings", () => {
  it("rejects bad openai_compatible base URLs and anthropic baseUrl", () => {
    const base = { kind: "openai_compatible", defaultModel: "m" };
    for (const baseUrl of [undefined, "http://x.test", "https://user:pw@x.test", "https://x.test/?a=1", "https://x.test/#f"]) {
      expect(save({ ...base, baseUrl }).ok).toBe(false);
    }
    expect(save({ kind: "anthropic", defaultModel: "m", baseUrl: "https://x.test" })).toEqual({
      ok: false,
      errors: [{ path: "/baseUrl", code: "notAllowed" }],
    });
  });

  it("builds a valid TENANT body with egress defaulting to false", () => {
    const r = save({ kind: "anthropic", defaultModel: " claude ", monthlyTokens: 10, monthlyCostUsd: 12.5, credentialRef: "vault:prov/1" });
    if (!r.ok) throw new Error("expected ok");
    expect(validate("settings-update", r.payload.body)).toEqual({ ok: true });
    expect(r.payload.body.scope).toBe("TENANT");
    expect(r.payload.header).toEqual({ "If-Match": '"3"' });
    expect(r.payload.body.values).toContainEqual({ key: "provider.egress.projectDocuments", value: false });
    expect(r.payload.body.values).toContainEqual({ key: "provider.model.default", value: "claude" });
    expect(r.payload.body.credentialRefs).toEqual(["vault:prov/1"]);
  });

  it("requires ifMatch and validates budgets", () => {
    expect(save({ kind: "openai", defaultModel: "m" }, "")).toEqual({ ok: false, errors: [{ path: "/ifMatch", code: "required" }] });
    const r = save({ kind: "openai", defaultModel: "m", monthlyTokens: 1.5, monthlyCostUsd: 0.001 });
    expect(r).toEqual({
      ok: false,
      errors: [{ path: "/monthlyTokens", code: "outOfRange" }, { path: "/monthlyCostUsd", code: "outOfRange" }],
    });
  });

  it("rejects key-like credentialRef without echoing it", () => {
    for (const ref of ["sk-ant-secret123", "x".repeat(257), "bad ref"]) {
      const r = save({ kind: "openai", defaultModel: "m", credentialRef: ref });
      expect(r.ok).toBe(false);
      expect(JSON.stringify(r)).not.toContain(ref);
    }
  });

  it("rejects fractional cents without rejecting valid two-decimal budgets", () => {
    for (const monthlyCostUsd of [0.000000001, 1.000000001, 0.001, -1, NaN, Infinity]) {
      expect(save({ kind: "openai", defaultModel: "m", monthlyCostUsd })).toEqual({
        ok: false,
        errors: [{ path: "/monthlyCostUsd", code: "outOfRange" }],
      });
    }
    for (const monthlyCostUsd of [0, 0.01, 0.29, 12.5, 100000000.01]) {
      const r = save({ kind: "openai", defaultModel: "m", monthlyCostUsd });
      expect(r.ok).toBe(true);
      if (!r.ok) throw new Error("expected ok");
      expect(r.payload.body.values).toContainEqual({ key: "provider.budget.monthlyCostUsd", value: monthlyCostUsd });
    }
  });

  it("reads settings and reports kind undefined when unset", () => {
    const r = save({ kind: "openai_compatible", baseUrl: "https://llm.test/v1", defaultModel: "m", monthlyTokens: 5, credentialRef: "ref:1" });
    if (!r.ok) throw new Error("expected ok");
    const settings = {
      scopeId, revision: 4, effectiveHash: hash, credentialRefs: r.payload.body.credentialRefs,
      values: [...r.payload.body.values, { key: "other.key", value: 1 }].map((v) => ({ ...v, origin: "TENANT" })),
    };
    expect(readProviderSettings(settings)).toEqual({
      kind: "openai_compatible", baseUrl: "https://llm.test/v1", defaultModel: "m", egressProjectDocuments: false,
      monthlyTokens: 5, credentialRef: "ref:1", effectiveHash: hash, revision: 4,
    });
    const empty = readProviderSettings({ scopeId, revision: 1, effectiveHash: hash, values: [], credentialRefs: [] });
    expect(empty.kind).toBeUndefined();
  });

  it("builds a valid synthetic connection test", () => {
    const p = buildProviderConnectionTestPayload({ scopeId, configHash: hash });
    expect(validate("connection-test-request", p.body)).toEqual({ ok: true });
    expect(p.body).toMatchObject({ kind: "PROVIDER", syntheticOnly: "REQUIRED", profileId: scopeId });
  });

  it("rejects connection tests without a valid saved hash and scope ID", () => {
    for (const configHash of ["", "a".repeat(63), "A".repeat(64), "g".repeat(64)]) {
      expect(() => buildProviderConnectionTestPayload({ scopeId, configHash }))
        .toThrow("Invalid connection-test-request.json payload");
    }
    expect(() => buildProviderConnectionTestPayload({ scopeId: "invalid", configHash: hash }))
      .toThrow("Invalid connection-test-request.json payload");
  });

  it("has no node: import", () => {
    expect(readFileSync(new URL("./provider-settings.ts", import.meta.url), "utf8")).not.toMatch(/from\s+["']node:/);
  });
});
