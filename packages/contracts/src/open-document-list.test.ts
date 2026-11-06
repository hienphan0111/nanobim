import { readFileSync } from "node:fs";
import { join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { CONTRACTS_DIR, validate } from "./index.js";

const example = JSON.parse(
  readFileSync(join(CONTRACTS_DIR, "examples", "open-document-list.json"), "utf8"),
) as { deviceId: string; items: Record<string, unknown>[] };

const item = (patch: Record<string, unknown> = {}) => ({ ...example.items[0], ...patch });
const list = (patch: Record<string, unknown> = {}) => validate("open-document-list", { ...example, ...patch }).ok;

describe("open-document-list", () => {
  it("accepts the example, an empty list and 512 items", () => {
    expect(validate("open-document-list", example)).toEqual({ ok: true });
    expect(list({ items: [] })).toBe(true);
    expect(list({ items: Array.from({ length: 512 }, () => item()) })).toBe(true);
  });

  it("rejects 513 items, extra keys, non-uuid ids and negative epoch", () => {
    expect(list({ items: Array.from({ length: 513 }, () => item()) })).toBe(false);
    expect(list({ extra: 1 })).toBe(false);
    expect(list({ items: [item({ extra: 1 })] })).toBe(false);
    expect(list({ deviceId: "nope" })).toBe(false);
    expect(list({ items: [item({ sessionId: "nope" })] })).toBe(false);
    expect(list({ items: [item({ epoch: -1 })] })).toBe(false);
    expect(list({ items: [item({ identityKind: "NAME_ONLY" })] })).toBe(false);
    expect(list({ items: [item({ displayName: "" })] })).toBe(false);
    expect(list({ items: [item({ documentKey: "k".repeat(513) })] })).toBe(false);
  });

  it("rejects a missing required field", () => {
    const { active: _active, ...rest } = item();
    expect(list({ items: [rest] })).toBe(false);
    const { items: _items, ...noItems } = example;
    expect(validate("open-document-list", noItems).ok).toBe(false);
  });

  it("requires an empty strict payload for local.listOpenDocuments", () => {
    const entry = (
      JSON.parse(readFileSync(join(CONTRACTS_DIR, "desktop-bridge.json"), "utf8")) as {
        entries: { method: string; payloadSchema: object; resultSchema: unknown }[];
      }
    ).entries.find((e) => e.method === "local.listOpenDocuments");
    if (!entry) throw new Error("local.listOpenDocuments missing from the bridge");
    expect(entry.resultSchema).toEqual({ $ref: "open-document-list.json" });
    const validatePayload = new Ajv2020({ strict: false }).compile(entry.payloadSchema);
    expect(validatePayload({})).toBe(true);
    expect(validatePayload({ x: 1 })).toBe(false);
  });

  it("accepts an optional activeView and rejects an empty uniqueId or unknown member", () => {
    expect(example.items.some((i) => "activeView" in i)).toBe(true);
    expect(example.items.some((i) => !("activeView" in i))).toBe(true);
    const view = { uniqueId: "u", name: "Level 1", viewType: "FloorPlan" };
    expect(list({ items: [item({ activeView: view })] })).toBe(true);
    expect(list({ items: [item({ activeView: { ...view, uniqueId: "" } })] })).toBe(false);
    expect(list({ items: [item({ activeView: { ...view, extra: 1 } })] })).toBe(false);
  });
});
