import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CONTRACTS_DIR, validate } from "./index.js";

const read = (name: string): unknown => JSON.parse(readFileSync(join(CONTRACTS_DIR, "examples", name), "utf8"));
const example = read("addin-channel-work.json") as { work: Record<string, unknown> };
const work = (patch: Record<string, unknown> = {}): unknown => ({ work: { ...example.work, ...patch } });
const ok = (v: unknown) => validate("addin-channel-work", v).ok;
const frame = (name: string) =>
  JSON.parse(readFileSync(join(CONTRACTS_DIR, "examples", "agent-channel", `${name}.frame.json`), "utf8")) as {
    json: Record<string, unknown>;
  };

describe("addin-channel-work", () => {
  it("accepts the work example and work: null", () => {
    expect(ok(example)).toBe(true);
    expect(ok(read("addin-channel-work-null.json"))).toBe(true);
    expect(ok({ work: null })).toBe(true);
  });

  it("accepts 1 and 100 fields", () => {
    expect(ok(work({ fields: ["a"] }))).toBe(true);
    expect(ok(work({ fields: Array.from({ length: 100 }, (_, i) => `f${i}`) }))).toBe(true);
  });

  it.each([
    ["root unknown member", { work: null, extra: 1 }],
    ["missing work", {}],
    ["work unknown member", work({ extra: 1 })],
    ["limits unknown member", work({ limits: { maxElements: 10000, maxBytes: 33554432, x: 1 } })],
    ["other kind", work({ kind: "snapshot.write" })],
    ["0 fields", work({ fields: [] })],
    ["101 fields", work({ fields: Array.from({ length: 101 }, (_, i) => `f${i}`) })],
    ["non-uuid workId", work({ workId: "nope" })],
    ["empty documentKey", work({ documentKey: "" })],
    ["negative epoch", work({ epoch: -1 })],
    ["bad scope", work({ scope: { kind: "NOPE" } })],
    ["scope unknown member", work({ scope: { kind: "ACTIVE_VIEW", extra: 1 } })],
    ["other maxElements", work({ limits: { maxElements: 9999, maxBytes: 33554432 } })],
    ["other maxBytes", work({ limits: { maxElements: 10000, maxBytes: 1 } })],
  ])("rejects %s", (_n, v) => {
    expect(ok(v)).toBe(false);
  });

  it("requires every work member", () => {
    for (const key of Object.keys(example.work)) {
      const rest = Object.fromEntries(Object.entries(example.work).filter(([k]) => k !== key));
      expect(ok({ work: rest })).toBe(false);
    }
  });

  it("golden frames carry valid payloads and results", () => {
    const req = frame("take-work-request").json;
    expect(validate("agent-channel-request", req).ok).toBe(true);
    expect(req.payload).toEqual({});
    const reply = frame("take-work-reply").json;
    expect(validate("agent-channel-reply", reply).ok).toBe(true);
    expect(ok(reply.result)).toBe(true);
    expect(frame("work-available-notification").json).toEqual({
      kind: "notification",
      type: "adapter.workAvailable",
      payload: {},
    });
  });

  describe("viewpoint.capture", () => {
    const cap = read("addin-channel-work-capture.json") as { work: Record<string, unknown> };
    const capWork = (patch: Record<string, unknown> = {}): unknown => ({ work: { ...cap.work, ...patch } });

    it("accepts the capture example, null and explicit elementRefs up to 1000", () => {
      expect(ok(cap)).toBe(true);
      expect(cap.work["elementRefs"]).toBeNull();
      expect(ok(capWork({ elementRefs: [] }))).toBe(true);
      expect(ok(capWork({ elementRefs: Array.from({ length: 1000 }, (_, i) => `e${i}`) }))).toBe(true);
    });

    it.each([
      ["1001 elementRefs", capWork({ elementRefs: Array.from({ length: 1001 }, (_, i) => `e${i}`) })],
      ["maxPixels 4096", capWork({ limits: { maxPixels: 4096, maxBytes: 8388608, maxElementRefs: 1000 } })],
      ["other maxBytes", capWork({ limits: { maxPixels: 2048, maxBytes: 1, maxElementRefs: 1000 } })],
      ["other maxElementRefs", capWork({ limits: { maxPixels: 2048, maxBytes: 8388608, maxElementRefs: 999 } })],
      ["limits unknown member", capWork({ limits: { maxPixels: 2048, maxBytes: 8388608, maxElementRefs: 1000, x: 1 } })],
      ["kind viewpoint.render", capWork({ kind: "viewpoint.render" })],
      ["unknown member", capWork({ extra: 1 })],
      ["empty viewUniqueId", capWork({ viewUniqueId: "" })],
      ["empty outputDirectory", capWork({ outputDirectory: "" })],
      ["empty documentKey", capWork({ documentKey: "" })],
      ["negative epoch", capWork({ epoch: -1 })],
      ["snapshot fields on a capture item", capWork({ fields: ["a"] })],
    ])("rejects %s", (_n, v) => {
      expect(ok(v)).toBe(false);
    });

    it("requires every capture member", () => {
      for (const key of Object.keys(cap.work)) {
        const rest = Object.fromEntries(Object.entries(cap.work).filter(([k]) => k !== key));
        expect(ok({ work: rest })).toBe(false);
      }
    });
  });

  describe("viewpoint.focus", () => {
    const foc = read("addin-channel-work-focus.json") as { work: Record<string, unknown> };
    const focWork = (patch: Record<string, unknown> = {}): unknown => ({ work: { ...foc.work, ...patch } });

    it("accepts the focus example, an empty element list and 1000 ids", () => {
      expect(ok(foc)).toBe(true);
      expect(ok(focWork({ elementUniqueIds: [] }))).toBe(true);
      expect(ok(focWork({ hasCamera: false }))).toBe(true);
      expect(ok(focWork({ elementUniqueIds: Array.from({ length: 1000 }, (_, i) => `e${i}`) }))).toBe(true);
    });

    it.each([
      ["1001 elementUniqueIds", focWork({ elementUniqueIds: Array.from({ length: 1001 }, (_, i) => `e${i}`) })],
      ["an empty element id", focWork({ elementUniqueIds: [""] })],
      ["empty viewUniqueId", focWork({ viewUniqueId: "" })],
      ["empty documentKey", focWork({ documentKey: "" })],
      ["negative epoch", focWork({ epoch: -1 })],
      ["non-boolean hasCamera", focWork({ hasCamera: "yes" })],
      ["unknown member", focWork({ extra: 1 })],
      ["capture member on a focus item", focWork({ elementRefs: null })],
    ])("rejects %s", (_n, v) => {
      expect(ok(v)).toBe(false);
    });

    it("requires every focus member", () => {
      for (const key of Object.keys(foc.work)) {
        const rest = Object.fromEntries(Object.entries(foc.work).filter(([k]) => k !== key));
        expect(ok({ work: rest })).toBe(false);
      }
    });
  });
});
