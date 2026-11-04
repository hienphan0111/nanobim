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
});
