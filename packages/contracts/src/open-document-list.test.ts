import { readFileSync } from "node:fs";
import { join } from "node:path";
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
        entries: { method: string; payloadSchema: unknown; resultSchema: unknown }[];
      }
    ).entries.find((e) => e.method === "local.listOpenDocuments");
    expect(entry?.payloadSchema).toEqual({ type: "object", properties: {}, additionalProperties: false });
    expect(entry?.resultSchema).toEqual({ $ref: "open-document-list.json" });
  });
});
