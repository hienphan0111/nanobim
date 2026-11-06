import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CONTRACTS_DIR, validate } from "./index.js";

const example = JSON.parse(
  readFileSync(join(CONTRACTS_DIR, "examples", "addin-channel-documents.json"), "utf8"),
) as { documents: Record<string, unknown>[] };

const item = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  ...example.documents[0],
  ...patch,
});
const check = (documents: unknown, extra: Record<string, unknown> = {}) =>
  validate("addin-channel-documents", { documents, ...extra }).ok;

describe("addin-channel-documents", () => {
  it("accepts the synthetic example", () => {
    expect(validate("addin-channel-documents", example)).toEqual({ ok: true });
  });

  it("accepts an empty list and exactly 64 items", () => {
    expect(check([])).toBe(true);
    expect(check(Array.from({ length: 64 }, () => item()))).toBe(true);
  });

  it("accepts boundary lengths and a large epoch", () => {
    expect(check([item({ documentKey: "k".repeat(512), displayName: "n".repeat(255) })])).toBe(true);
    expect(check([item({ epoch: 2 ** 53 - 1 })])).toBe(true);
  });

  it("rejects 65 items", () => {
    expect(check(Array.from({ length: 65 }, () => item()))).toBe(false);
  });

  it("rejects an unknown key on the root or an item", () => {
    expect(check(example.documents, { extra: 1 })).toBe(false);
    expect(check([item({ extra: 1 })])).toBe(false);
  });

  it.each([
    ["empty documentKey", { documentKey: "" }],
    ["513-char documentKey", { documentKey: "k".repeat(513) }],
    ["empty displayName", { displayName: "" }],
    ["256-char displayName", { displayName: "n".repeat(256) }],
    ["negative epoch", { epoch: -1 }],
    ["fractional epoch", { epoch: 1.5 }],
    ["unknown identityKind", { identityKind: "NAME_ONLY" }],
    ["non-boolean active", { active: "true" }],
  ])("rejects %s", (_name, patch) => {
    expect(check([item(patch)])).toBe(false);
  });

  it("requires every item field and the documents key", () => {
    for (const key of ["documentKey", "identityKind", "displayName", "epoch", "active"]) {
      const rest = Object.fromEntries(Object.entries(item()).filter(([k]) => k !== key));
      expect(check([rest])).toBe(false);
    }
    expect(validate("addin-channel-documents", {}).ok).toBe(false);
  });

  describe("activeView", () => {
    const view = { uniqueId: "view-uid", name: "Level 1", viewType: "FloorPlan" };

    it("accepts the example with and without activeView", () => {
      expect(example.documents.some((d) => "activeView" in d)).toBe(true);
      expect(example.documents.some((d) => !("activeView" in d))).toBe(true);
      expect(check([item({ activeView: view })])).toBe(true);
      expect(check([item({ activeView: { ...view, name: "" } })])).toBe(true);
    });

    it.each([
      ["empty uniqueId", { ...view, uniqueId: "" }],
      ["unknown member", { ...view, extra: 1 }],
      ["missing name", { uniqueId: "u", viewType: "FloorPlan" }],
      ["missing viewType", { uniqueId: "u", name: "n" }],
      ["non-string name", { ...view, name: 1 }],
    ])("rejects activeView with %s", (_n, activeView) => {
      expect(check([item({ activeView })])).toBe(false);
    });
  });
});
