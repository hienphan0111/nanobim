import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CONTRACTS_DIR, SCHEMAS_DIR, validate } from "./index.js";

type Json = Record<string, unknown>;

function readJson(path: string): Json {
  return JSON.parse(readFileSync(path, "utf8")) as Json;
}

function example(name: string): Json {
  return readJson(join(CONTRACTS_DIR, "examples", `${name}.json`));
}

const DEVICE_METHODS = [
  "shared.enrollDevice",
  "shared.rotateDeviceCredential",
  "shared.revokeDevice",
  "shared.listDevices",
];
const FORBIDDEN_NAMES = new Set(["token", "credential", "licensetoken", "refreshtoken", "secret", "apikey"]);

// Collect property names reachable from a schema, resolving $refs against the schemas directory.
function propertyNames(node: unknown, file: string | undefined, seen: Set<string>, out: string[]): void {
  if (Array.isArray(node)) {
    for (const n of node) propertyNames(n, file, seen, out);
    return;
  }
  if (typeof node !== "object" || node === null) return;
  const obj = node as Json;
  if (typeof obj["$ref"] === "string") {
    const [refFile = "", pointer = ""] = obj["$ref"].split("#");
    const target = refFile === "" ? file : refFile;
    if (target === undefined) throw new Error(`Unresolvable $ref ${obj["$ref"]}`);
    const key = `${target}#${pointer}`;
    if (seen.has(key)) return;
    seen.add(key);
    let resolved: unknown = readJson(join(SCHEMAS_DIR, target));
    for (const seg of pointer.split("/").filter(Boolean)) resolved = (resolved as Json)[seg];
    propertyNames(resolved, target, seen, out);
    return;
  }
  for (const [k, v] of Object.entries(obj)) {
    if (k === "properties" && typeof v === "object" && v !== null) {
      out.push(...Object.keys(v));
    }
    propertyNames(v, file, seen, out);
  }
}

describe("device enrollment contracts", () => {
  const bridge = readJson(join(CONTRACTS_DIR, "desktop-bridge.json")) as {
    entries: { method: string; resultSchema: unknown }[];
  };

  it("registers all four operations as bridge methods", () => {
    const methods = bridge.entries.map((e) => e.method);
    for (const m of DEVICE_METHODS) expect(methods).toContain(m);
  });

  it("never lets a bridge result schema carry a credential or secret", () => {
    for (const entry of bridge.entries) {
      const names: string[] = [];
      propertyNames(entry.resultSchema, undefined, new Set(), names);
      const leaked = names.filter((n) => FORBIDDEN_NAMES.has(n.toLowerCase()));
      expect(leaked, entry.method).toEqual([]);
    }
  });

  it("keeps the credential only in the HTTP response schema", () => {
    const names: string[] = [];
    propertyNames({ $ref: "device-credential.json" }, undefined, new Set(), names);
    expect(names).toContain("token");
    const deviceResults = bridge.entries.filter((e) => DEVICE_METHODS.includes(e.method));
    expect(deviceResults).toHaveLength(4);
    for (const e of deviceResults) expect(JSON.stringify(e.resultSchema)).not.toContain("device-credential.json");
  });

  it("rejects bridge-result payloads that include a credential", () => {
    const withCredential = { ...example("device-enrollment-result"), credential: { token: "x" } };
    expect(validate("device-enrollment-result", withCredential).ok).toBe(false);
  });

  it("uses a placeholder, not a credential-looking value, in the example", () => {
    const token = (example("device-credential")["credential"] as { token: string }).token;
    expect(token).toMatch(/^PLACEHOLDER-NOT-A-REAL-CREDENTIAL$/);
  });

  describe("negative validation", () => {
    it("rejects a malformed deviceId UUID", () => {
      const req = { ...example("device-enroll-request"), deviceId: "not-a-uuid" };
      expect(validate("device-enroll-request", req).ok).toBe(false);
      expect(validate("device", { ...example("device"), deviceId: "1234" }).ok).toBe(false);
    });

    it("rejects unexpected enrollment fields", () => {
      const req = { ...example("device-enroll-request"), userId: "00000000-0000-4000-8000-0000000000a1" };
      expect(validate("device-enroll-request", req).ok).toBe(false);
    });

    it("rejects duplicate adapter lanes", () => {
      const req = { ...example("device-enroll-request"), adapterLanes: ["synthetic-lane", "synthetic-lane"] };
      expect(validate("device-enroll-request", req).ok).toBe(false);
    });

    it("rejects missing enrollment fields", () => {
      const { adapterLanes: _omitted, ...rest } = example("device-enroll-request");
      expect(validate("device-enroll-request", rest).ok).toBe(false);
    });

    it("rejects a wrong credential audience", () => {
      const meta = { ...example("device-credential-metadata"), audience: "mach-desktop" };
      expect(validate("device-credential-metadata", meta).ok).toBe(false);
    });

    it("rejects wrong credential capabilities", () => {
      for (const capabilities of [["model.write"], ["model.read", "admin"], []]) {
        const meta = { ...example("device-credential-metadata"), capabilities };
        expect(validate("device-credential-metadata", meta).ok, JSON.stringify(capabilities)).toBe(false);
      }
    });

    it("rejects a scope that is not device:<uuid>", () => {
      const meta = { ...example("device-credential-metadata"), scope: "device:abc" };
      expect(validate("device-credential-metadata", meta).ok).toBe(false);
    });

    it("rejects an unknown device status", () => {
      expect(validate("device", { ...example("device"), status: "PAUSED" }).ok).toBe(false);
    });
  });

  describe("listDevices pagination limit", () => {
    const entry = bridge.entries.find((e) => e.method === "shared.listDevices") as unknown as {
      payloadSchema: { properties: { query: { properties: { limit: Json } } } };
    };

    it("bounds limit to 1-100 in the bridge payload", () => {
      expect(entry.payloadSchema.properties.query.properties.limit).toMatchObject({ minimum: 1, maximum: 100 });
    });

    it("rejects limit 0 and 101 in desktop-command", () => {
      for (const limit of [0, 101]) {
        const command = {
          bridgeVersion: 1,
          requestId: "00000000-0000-4000-8000-000000000001",
          rendererSessionId: "00000000-0000-4000-8000-000000000002",
          method: "shared.listDevices",
          timeoutMs: 1000,
          payload: { query: { limit } },
        };
        expect(validate("desktop-command", command).ok, String(limit)).toBe(false);
      }
      const ok = {
        bridgeVersion: 1,
        requestId: "00000000-0000-4000-8000-000000000001",
        rendererSessionId: "00000000-0000-4000-8000-000000000002",
        method: "shared.listDevices",
        timeoutMs: 1000,
        payload: { query: { limit: 100 } },
      };
      expect(validate("desktop-command", ok)).toEqual({ ok: true });
    });
  });
});
