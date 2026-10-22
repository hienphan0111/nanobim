import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CONTRACTS_DIR, validate } from "./index.js";

const FORBIDDEN = new Set(["token", "credential", "licensetoken", "refreshtoken", "secret", "apikey"]);

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8")) as unknown;
}

function resolveRef(ref: string, file: string): { schema: unknown; file: string } {
  const [refFile = "", pointer = ""] = ref.split("#");
  const target = refFile === "" ? file : join(CONTRACTS_DIR, "schemas", refFile);
  let node = readJson(target);
  for (const raw of pointer.split("/").slice(1)) {
    node = (node as Record<string, unknown>)[raw.replace(/~1/g, "/").replace(/~0/g, "~")];
  }
  return { schema: node, file: target };
}

// Collects every property name reachable from a schema, following $ref across files.
function propertyNames(node: unknown, file: string, seen: Set<string>, out: Set<string>): void {
  if (Array.isArray(node)) {
    for (const n of node) propertyNames(n, file, seen, out);
    return;
  }
  if (typeof node !== "object" || node === null) return;
  const obj = node as Record<string, unknown>;
  if (typeof obj["$ref"] === "string") {
    const key = `${file}|${obj["$ref"]}`;
    if (seen.has(key)) return;
    seen.add(key);
    const target = resolveRef(obj["$ref"], file);
    propertyNames(target.schema, target.file, seen, out);
    return;
  }
  const properties = obj["properties"];
  if (typeof properties === "object" && properties !== null) {
    for (const name of Object.keys(properties)) out.add(name);
  }
  for (const value of Object.values(obj)) propertyNames(value, file, seen, out);
}

interface BridgeEntry {
  method: string;
  resultSchema: unknown;
}

describe("bridge results carry no secrets", () => {
  const bridgeFile = join(CONTRACTS_DIR, "desktop-bridge.json");
  const bridge = readJson(bridgeFile) as { entries: BridgeEntry[] };

  it.each(bridge.entries.map((e) => [e.method, e] as const))(
    "%s result has no token/credential property",
    (_method, entry) => {
      const names = new Set<string>();
      propertyNames(entry.resultSchema, join(CONTRACTS_DIR, "schemas", "_"), new Set(), names);
      expect([...names].filter((n) => FORBIDDEN.has(n.toLowerCase()))).toEqual([]);
    },
  );

  it("binds shared.getEntitlements to the token-free EntitlementSummary", () => {
    const entry = bridge.entries.find((e) => e.method === "shared.getEntitlements");
    expect(entry?.resultSchema).toEqual({ $ref: "entitlement-summary.json" });
  });
});

describe("entitlement schemas", () => {
  const policy = readJson(join(CONTRACTS_DIR, "examples", "entitlement-policy.json")) as Record<string, unknown>;
  const summary = readJson(join(CONTRACTS_DIR, "examples", "entitlement-summary.json")) as Record<string, unknown>;

  it("accepts the interim examples", () => {
    expect(policy["interim"]).toBe(true);
    expect(validate("entitlement-policy", policy)).toEqual({ ok: true });
    expect(validate("entitlement-summary", summary)).toEqual({ ok: true });
  });

  it("rejects an unknown state", () => {
    expect(validate("entitlement-policy", { ...policy, state: "SUSPENDED" }).ok).toBe(false);
    expect(validate("entitlement-summary", { ...summary, state: "SUSPENDED" }).ok).toBe(false);
  });

  it("requires reasonCode on a disabled module only", () => {
    const disabled = { moduleId: "cad-to-bim", enabled: false };
    expect(validate("entitlement-policy", { ...policy, modules: [disabled] }).ok).toBe(false);
    expect(validate("entitlement-summary", { ...summary, modules: [disabled] }).ok).toBe(false);
    const enabled = { moduleId: "core", enabled: true };
    expect(validate("entitlement-policy", { ...policy, modules: [enabled] })).toEqual({ ok: true });
  });

  it("rejects a summary that carries licenseToken", () => {
    expect(validate("entitlement-summary", { ...summary, licenseToken: "x" }).ok).toBe(false);
  });

  it("requires settingsScopeIds with exactly {user, tenant} uuids", () => {
    const { settingsScopeIds, ...withoutIds } = policy;
    const { settingsScopeIds: _summaryIds, ...summaryWithoutIds } = summary;
    expect(settingsScopeIds).toBeDefined();
    expect(validate("entitlement-policy", withoutIds).ok).toBe(false);
    expect(validate("entitlement-summary", summaryWithoutIds).ok).toBe(false);
    const ids = settingsScopeIds as Record<string, string>;
    expect(validate("entitlement-policy", { ...policy, settingsScopeIds: { ...ids, device: ids["user"] } }).ok).toBe(false);
    expect(validate("entitlement-policy", { ...policy, settingsScopeIds: { ...ids, user: "not-a-uuid" } }).ok).toBe(false);
    expect(validate("entitlement-summary", { ...summary, settingsScopeIds: { user: ids["user"] } }).ok).toBe(false);
  });
});

describe("settings scope ids on bootstrap and project", () => {
  const read = (name: string): Record<string, unknown> =>
    readJson(join(CONTRACTS_DIR, "examples", name)) as Record<string, unknown>;

  it("keeps settingsScopeIds optional on desktop-bootstrap and checks its uuids", () => {
    const signedOut = read("desktop-bootstrap.json");
    const signedIn = read("desktop-bootstrap-signed-in.json");
    expect(signedOut["settingsScopeIds"]).toBeUndefined();
    expect(validate("desktop-bootstrap", signedOut)).toEqual({ ok: true });
    expect(validate("desktop-bootstrap", signedIn)).toEqual({ ok: true });
    const ids = signedIn["settingsScopeIds"] as Record<string, string>;
    expect(validate("desktop-bootstrap", { ...signedIn, settingsScopeIds: { ...ids, user: "x" } }).ok).toBe(false);
  });

  it("accepts project settingsScopeId as an optional uuid", () => {
    const project = read("project.json");
    expect(validate("project", project)).toEqual({ ok: true });
    const { settingsScopeId: _id, ...without } = project;
    expect(validate("project", without)).toEqual({ ok: true });
    expect(validate("project", { ...project, settingsScopeId: "nope" }).ok).toBe(false);
  });
});
