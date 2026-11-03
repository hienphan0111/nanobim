import { readFileSync } from "node:fs";
import { join } from "node:path";
import { load } from "js-yaml";
import { describe, expect, it } from "vitest";
import { CONTRACTS_DIR, validate } from "./index.js";

const readJson = (path: string): unknown => JSON.parse(readFileSync(join(CONTRACTS_DIR, path), "utf8")) as unknown;
const example = (name: string) => readJson(join("examples", name)) as Record<string, unknown>;
const source = readJson(join("schemas", "desktop-bootstrap.json"));

describe("desktop-bootstrap agentBuildHash", () => {
  const ready = example("desktop-bootstrap-ready.json");

  it("accepts null and a 64-char lowercase hex hash", () => {
    expect(validate("desktop-bootstrap", ready)).toEqual({ ok: true });
    expect(validate("desktop-bootstrap", { ...ready, agentBuildHash: null })).toEqual({ ok: true });
  });

  it("rejects a missing, uppercase, 63-char or non-string hash", () => {
    const { agentBuildHash: _hash, ...without } = ready;
    expect(validate("desktop-bootstrap", without).ok).toBe(false);
    for (const bad of ["A".repeat(64), "a".repeat(63), 7]) {
      expect(validate("desktop-bootstrap", { ...ready, agentBuildHash: bad }).ok).toBe(false);
    }
  });

  it.each(["openapi.bundled.yaml", "local-openapi.bundled.yaml"])("is embedded unchanged in %s", (file) => {
    const doc = load(readFileSync(join(CONTRACTS_DIR, file), "utf8")) as {
      components: { schemas: Record<string, unknown> };
    };
    expect(doc.components.schemas["desktop-bootstrap"]).toEqual(source);
  });
});
