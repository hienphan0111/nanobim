import { readFileSync } from "node:fs";
import { join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import { CONTRACTS_DIR, validate } from "./index.js";

interface BridgeEntry {
  method: string;
  payloadSchema: object;
  resultSchema: unknown;
}

const bridge = JSON.parse(readFileSync(join(CONTRACTS_DIR, "desktop-bridge.bundled.json"), "utf8")) as {
  entries: BridgeEntry[];
};
const listEntry = bridge.entries.find((e) => e.method === "shared.listQtoRows");
if (!listEntry) throw new Error("shared.listQtoRows missing from the bridge");
const ajv = new Ajv2020({ strict: false });
addFormats(ajv);
const validateQuery = ajv.compile(listEntry.payloadSchema);

const projectId = "00000000-0000-4000-8000-000000000001";
const runId = "00000000-0000-4000-8000-000000000002";
const payload = (query: object): object => ({ path: { projectId, runId }, query });

const example = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(CONTRACTS_DIR, "examples", `${name}.json`), "utf8")) as Record<string, unknown>;
const row = (patch: object): Record<string, unknown> => ({ ...example("qto-row"), ...patch });

describe("listQtoRows query", () => {
  it("accepts allowlisted sort, direction, filters and limit 1..100", () => {
    expect(validateQuery(payload({ sort: "category", direction: "DESC", limit: 100, unit: "m2", completeness: "PARTIAL", category: "Walls" }))).toBe(true);
    expect(validateQuery(payload({ limit: 1 }))).toBe(true);
  });

  it.each([{ sort: "elementName" }, { direction: "UP" }, { limit: 0 }, { limit: 101 }, { unit: "ft" }])(
    "rejects %j",
    (query) => {
      expect(validateQuery(payload(query))).toBe(false);
    },
  );
});

describe("qto-row quantities", () => {
  it("accepts a MISSING row with null quantities", () => {
    expect(validate("qto-row", row({ quantityStatus: "MISSING", rawQuantity: null, roundedQuantity: null }))).toEqual({ ok: true });
  });

  it("rejects a MISSING row with 0 (unknown is never zero)", () => {
    expect(validate("qto-row", row({ quantityStatus: "MISSING", rawQuantity: 0, roundedQuantity: 0 })).ok).toBe(false);
  });

  it("rejects an OK row with null quantities", () => {
    expect(validate("qto-row", row({ quantityStatus: "OK", rawQuantity: null, roundedQuantity: null })).ok).toBe(false);
  });

  it("accepts an OK row with numbers", () => {
    expect(validate("qto-row", row({ quantityStatus: "OK", rawQuantity: 1.234, roundedQuantity: 1.23 }))).toEqual({ ok: true });
  });

  it("rejects mixing a unit with a different quantity kind", () => {
    expect(validate("qto-row", row({ quantityKind: "AREA", unit: "m3" })).ok).toBe(false);
  });

  it("rejects EXCLUDED rows not flagged excluded", () => {
    expect(validate("qto-row", row({ quantityStatus: "EXCLUDED", excluded: false })).ok).toBe(false);
  });
});

describe("qto-row-list", () => {
  it("requires snapshotToken and caps items at 100", () => {
    const list = example("qto-row-list");
    const { snapshotToken: _omitted, ...withoutToken } = list;
    expect(validate("qto-row-list", withoutToken).ok).toBe(false);
    const item = (list["items"] as unknown[])[0];
    expect(validate("qto-row-list", { ...list, items: Array.from({ length: 101 }, () => item) }).ok).toBe(false);
  });
});

describe("bridge results never carry secrets", () => {
  const forbidden = new Set(["token", "credential", "licenseToken", "refreshToken", "secret", "apiKey"]);

  function findSecretNames(node: unknown, path: string, found: string[]): string[] {
    if (Array.isArray(node)) {
      node.forEach((n, i) => findSecretNames(n, `${path}[${i}]`, found));
    } else if (typeof node === "object" && node !== null) {
      for (const [key, value] of Object.entries(node)) {
        if (key === "properties" && typeof value === "object" && value !== null) {
          for (const name of Object.keys(value)) if (forbidden.has(name)) found.push(`${path}.${name}`);
        }
        findSecretNames(value, `${path}.${key}`, found);
      }
    }
    return found;
  }

  it("has no token/credential/secret property in any bridge result schema", () => {
    // The bundled bridge has every $ref already resolved.
    const offenders = bridge.entries.flatMap((e) => findSecretNames(e.resultSchema, e.method, []));
    expect(offenders).toEqual([]);
  });
});

describe("qto filterHash", () => {
  const list = example("qto-row-list");
  const exp = example("qto-export-request");
  const { filterHash: _h, ...listNoHash } = list;
  const { filterHash: _e, ...expNoHash } = exp;

  it("requires a lowercase 64-hex filterHash on the row list", () => {
    expect(validate("qto-row-list", list)).toEqual({ ok: true });
    expect(validate("qto-row-list", listNoHash).ok).toBe(false);
    expect(validate("qto-row-list", { ...list, filterHash: "A".repeat(64) }).ok).toBe(false);
    expect(validate("qto-row-list", { ...list, filterHash: "abc123" }).ok).toBe(false);
  });

  it("requires filterHash for FILTERED_ROWS and forbids it for WHOLE_RUN", () => {
    expect(validate("qto-export-request", exp)).toEqual({ ok: true });
    expect(validate("qto-export-request", expNoHash).ok).toBe(false);
    expect(validate("qto-export-request", { ...expNoHash, selection: "WHOLE_RUN" })).toEqual({ ok: true });
    expect(validate("qto-export-request", { ...exp, selection: "WHOLE_RUN" }).ok).toBe(false);
  });
});
