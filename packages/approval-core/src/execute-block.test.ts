import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { approvalRemainingMs, executeBlockReason } from "./execute-block.js";

const hash = "a".repeat(64);
const expiresAt = "2026-10-18T12:00:00.000Z";
const t = Date.parse(expiresAt);
const approval = {
  id: "11111111-1111-4111-8111-111111111111",
  changeSetId: "22222222-2222-4222-8222-222222222222",
  planHash: hash,
  actorId: "33333333-3333-4333-8333-333333333333",
  expiresAt,
};

describe("executeBlockReason", () => {
  it("is null when valid, unexpired and hash matches", () => {
    expect(executeBlockReason({ approval, currentPlanHash: hash, now: t - 1 })).toBeNull();
  });
  it("flags schema failures first", () => {
    const bad = { ...approval, planHash: "xyz" };
    expect(executeBlockReason({ approval: bad, currentPlanHash: "other", now: t + 1 })).toEqual({ key: "approval.invalid" });
    const { expiresAt: _e, ...missing } = approval;
    expect(executeBlockReason({ approval: missing, currentPlanHash: hash, now: 0 })).toEqual({ key: "approval.invalid" });
  });
  it("treats a schema-valid but unparseable expiresAt (leap second) as invalid", () => {
    const leap = { ...approval, expiresAt: "2026-12-31T23:59:60Z" };
    expect(executeBlockReason({ approval: leap, currentPlanHash: hash, now: 0 })).toEqual({ key: "approval.invalid" });
  });
  it("expires at exactly expiresAt, before the hash check", () => {
    expect(executeBlockReason({ approval, currentPlanHash: hash, now: t })).toEqual({ key: "approval.expired" });
    expect(executeBlockReason({ approval, currentPlanHash: "other", now: t })).toEqual({ key: "approval.expired" });
  });
  it("flags a changed plan hash, case-sensitively", () => {
    expect(executeBlockReason({ approval, currentPlanHash: "b".repeat(64), now: t - 1 })).toEqual({ key: "approval.planChanged" });
    expect(executeBlockReason({ approval: { ...approval, planHash: "ab".repeat(32) }, currentPlanHash: "AB".repeat(32), now: t - 1 })).toEqual({ key: "approval.planChanged" });
  });
});

describe("approvalRemainingMs", () => {
  it("counts down and never goes negative", () => {
    expect(approvalRemainingMs(approval, t - 500)).toBe(500);
    expect(approvalRemainingMs(approval, t)).toBe(0);
    expect(approvalRemainingMs(approval, t + 5000)).toBe(0);
    expect(approvalRemainingMs({ expiresAt: "2026-12-31T23:59:60Z" }, 0)).toBe(0);
  });
});

describe("browser safety", () => {
  it("has no node: imports in src", () => {
    const dir = __dirname.endsWith("src") ? __dirname : join(__dirname, "src");
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".ts") && !n.endsWith(".test.ts"))) {
      expect(readFileSync(join(dir, f), "utf8")).not.toMatch(/node:/);
    }
  });
});
