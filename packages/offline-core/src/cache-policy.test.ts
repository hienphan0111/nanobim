import { describe, expect, it } from "vitest";
import { draftWarning, isWithinTtl } from "./cache-policy.js";

const DAY = 24 * 60 * 60 * 1000;
const t0 = new Date("2026-10-01T00:00:00Z");
const at = (ms: number) => new Date(t0.getTime() + ms);

describe("isWithinTtl", () => {
  const entry = { lastSyncAt: t0.toISOString() };
  it("is true just before the TTL", () => {
    expect(isWithinTtl(entry, at(7 * DAY - 1), 7 * DAY)).toBe(true);
  });
  it("is false exactly at the TTL (fail closed)", () => {
    expect(isWithinTtl(entry, at(7 * DAY), 7 * DAY)).toBe(false);
  });
  it("is false after the TTL", () => {
    expect(isWithinTtl(entry, at(8 * DAY), 7 * DAY)).toBe(false);
  });
  it("fails closed on an unparseable timestamp", () => {
    expect(isWithinTtl({ lastSyncAt: "nope" }, t0, 7 * DAY)).toBe(false);
  });
});

describe("draftWarning", () => {
  const config = { draftWarningMs: 30 * DAY };
  const draft = { createdAt: t0.toISOString() };
  it("is false up to and including the threshold", () => {
    expect(draftWarning(draft, at(30 * DAY), config)).toBe(false);
  });
  it("is true after the threshold", () => {
    expect(draftWarning(draft, at(30 * DAY + 1), config)).toBe(true);
  });
  it("is false for an unparseable timestamp", () => {
    expect(draftWarning({ createdAt: "nope" }, at(99 * DAY), config)).toBe(false);
  });
});
