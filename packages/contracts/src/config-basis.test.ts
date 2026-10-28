import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CONTRACTS_DIR, validate } from "./index.js";
import { BRIDGE_REGISTRY } from "./generated/bridge-registry.js";

const readExample = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(CONTRACTS_DIR, "examples", name), "utf8")) as Record<string, unknown>;

const version = readExample("basis-version.json");
const create = readExample("basis-version-create.json");
const list = readExample("basis-version-list.json");
const ID = "a2c4e6f8-1b3d-4a5c-8e7f-9012b3c4d5e6";
const ids = (n: number): string[] =>
  Array.from({ length: n }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);

describe("config-basis examples", () => {
  it.each([
    ["basis-version", version],
    ["basis-version-create", create],
    ["basis-version-list", list],
  ] as const)("accepts the %s example", (name, example) => {
    expect(validate(name, example)).toEqual({ ok: true });
  });
});

describe("basis-version", () => {
  const bad = (patch: Record<string, unknown>): boolean => validate("basis-version", { ...version, ...patch }).ok;

  it("rejects an unknown property", () => {
    expect(bad({ methodRefs: [] })).toBe(false);
  });

  it("rejects a duplicate sourceRevisionIds entry", () => {
    expect(bad({ sourceRevisionIds: [ID, ID] })).toBe(false);
  });

  it("accepts 1 and 100 sources, rejects 0 and 101", () => {
    expect(bad({ sourceRevisionIds: ids(1) })).toBe(true);
    expect(bad({ sourceRevisionIds: ids(100) })).toBe(true);
    expect(bad({ sourceRevisionIds: [] })).toBe(false);
    expect(bad({ sourceRevisionIds: ids(101) })).toBe(false);
  });

  it("limits assumptions to 4000 characters and allows null", () => {
    expect(bad({ assumptions: "a".repeat(4000) })).toBe(true);
    expect(bad({ assumptions: null })).toBe(true);
    expect(bad({ assumptions: "a".repeat(4001) })).toBe(false);
  });

  it("rejects a state outside the enum", () => {
    expect(bad({ state: "DRAFT" })).toBe(false);
  });

  it("requires every field", () => {
    for (const key of Object.keys(version)) {
      const { [key]: _omitted, ...rest } = version;
      expect(validate("basis-version", rest).ok).toBe(false);
    }
  });
});

describe("basis-version-create", () => {
  it("accepts a body without assumptions", () => {
    const { assumptions: _assumptions, ...rest } = create;
    expect(validate("basis-version-create", rest).ok).toBe(true);
  });

  it("accepts null assumptions", () => {
    expect(validate("basis-version-create", { ...create, assumptions: null }).ok).toBe(true);
  });

  it("rejects a body with state", () => {
    expect(validate("basis-version-create", { ...create, state: "APPROVED_ACTIVE" }).ok).toBe(false);
  });

  it("requires sourceRevisionIds and effectiveDate", () => {
    const { sourceRevisionIds: _s, ...noSources } = create;
    const { effectiveDate: _e, ...noDate } = create;
    expect(validate("basis-version-create", noSources).ok).toBe(false);
    expect(validate("basis-version-create", noDate).ok).toBe(false);
  });
});

describe("basis-version-list", () => {
  it("rejects snapshotToken", () => {
    expect(validate("basis-version-list", { ...list, snapshotToken: "t" }).ok).toBe(false);
  });
});

describe("bridge registry", () => {
  const bridge = JSON.parse(readFileSync(join(CONTRACTS_DIR, "desktop-bridge.json"), "utf8")) as {
    entries: { method: string; status: string }[];
  };

  it.each(["shared.getConfigVersion", "shared.listBasisVersions", "shared.createBasisVersion"] as const)(
    "has %s as a schema-baseline shared method",
    (method) => {
      expect(BRIDGE_REGISTRY[method].target).toBe("shared");
      expect(BRIDGE_REGISTRY[method].phase).toBe("P2");
      expect(bridge.entries.find((e) => e.method === method)?.status).toBe("SCHEMA_BASELINE_NOT_IMPLEMENTED");
    },
  );
});
