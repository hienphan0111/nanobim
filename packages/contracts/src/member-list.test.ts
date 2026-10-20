import { readFileSync } from "node:fs";
import { join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import { CONTRACTS_DIR, validate } from "./index.js";

interface BridgeEntry {
  method: string;
  payloadSchema: object;
}

const bridge = JSON.parse(readFileSync(join(CONTRACTS_DIR, "desktop-bridge.bundled.json"), "utf8")) as {
  entries: BridgeEntry[];
};
const entryOf = (method: string): BridgeEntry => {
  const e = bridge.entries.find((x) => x.method === method);
  if (!e) throw new Error(`${method} missing from the bridge`);
  return e;
};
const ajv = new Ajv2020({ strict: false });
addFormats(ajv);
const validateGetProject = ajv.compile(entryOf("shared.getProject").payloadSchema);
const validateListMembers = ajv.compile(entryOf("shared.listMembers").payloadSchema);

const projectId = "00000000-0000-4000-8000-000000000001";
const example = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(CONTRACTS_DIR, "examples", `${name}.json`), "utf8")) as Record<string, unknown>;

describe("getProject payload", () => {
  it("requires a uuid projectId", () => {
    expect(validateGetProject({ path: { projectId } })).toBe(true);
    expect(validateGetProject({ path: { projectId: "nope" } })).toBe(false);
    expect(validateGetProject({})).toBe(false);
  });
});

describe("listMembers query", () => {
  it("accepts limit 1..100 and a cursor", () => {
    expect(validateListMembers({ path: { projectId }, query: { limit: 1, cursor: "abc" } })).toBe(true);
    expect(validateListMembers({ path: { projectId }, query: { limit: 100 } })).toBe(true);
  });

  it.each([0, 101])("rejects limit %d", (limit) => {
    expect(validateListMembers({ path: { projectId }, query: { limit } })).toBe(false);
  });
});

describe("member-list", () => {
  it("accepts the example, including inactive members", () => {
    const ex = example("member-list");
    expect(validate("member-list", ex)).toEqual({ ok: true });
    expect((ex.items as { active: boolean }[]).some((m) => !m.active)).toBe(true);
  });

  it("rejects a list without nextCursor", () => {
    const { nextCursor: _omit, ...rest } = example("member-list");
    expect(validate("member-list", rest).ok).toBe(false);
  });
});
