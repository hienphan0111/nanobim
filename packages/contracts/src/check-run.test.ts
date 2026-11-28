import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REASON_CODES } from "../../check-core/src/rules/evaluate.js";
import { CONTRACTS_DIR, validate } from "./index.js";
import { BRIDGE_REGISTRY } from "./generated/bridge-registry.js";
import { validate as validateBrowser } from "./browser.js";

type Rec = Record<string, unknown>;
const read = (name: string): Rec =>
  JSON.parse(readFileSync(join(CONTRACTS_DIR, "examples", name), "utf8")) as Rec;
const schema = (name: string): Rec =>
  JSON.parse(readFileSync(join(CONTRACTS_DIR, "schemas", name), "utf8")) as Rec;

const run = read("check-run.json");
const partial = read("check-run-partial.json");
const finding = read("finding.json");

describe("check-run", () => {
  it("accepts the SUCCEEDED and PARTIAL examples", () => {
    expect(validate("check-run", run).ok).toBe(true);
    expect(validate("check-run", partial).ok).toBe(true);
    expect(validate("check-run-list", read("check-run-list.json")).ok).toBe(true);
  });

  it("rejects the unknown property in the negative fixture", () => {
    expect(validate("check-run", read("check-run-invalid.json")).ok).toBe(false);
  });

  it("orders the list example by createdAt descending, then id descending", () => {
    const { items } = read("check-run-list.json") as { items: { createdAt: string; id: string }[] };
    const keys = items.map(({ createdAt, id }) => `${createdAt}/${id}`);
    expect(keys).toEqual([...keys].sort().reverse());
  });

  it("PARTIAL example has coverage with notEvaluatedRows > 0", () => {
    const rules = (partial["coverage"] as { rules: { notEvaluatedRows: number } }).rules;
    expect(partial["state"]).toBe("PARTIAL");
    expect(rules.notEvaluatedRows).toBeGreaterThan(0);
  });

  it("accepts a queued run with null results", () => {
    expect(
      validate("check-run", {
        ...run,
        state: "QUEUED",
        completedAt: null,
        coverage: null,
        ruleSummaries: null,
        findingCount: null,
      }).ok,
    ).toBe(true);
  });

  it.each([
    ["unknown property", { extra: 1 }],
    ["unknown state", { state: "DONE" }],
    ["negative findingCount", { findingCount: -1 }],
    ["missing coverage member", { coverage: { elements: { expected: 1, read: 1, unsupported: 0, failed: 0 } } }],
    ["non-uuid id", { id: "job-1" }],
  ])("rejects %s", (_n, patch) => {
    expect(validate("check-run", { ...run, ...patch }).ok).toBe(false);
  });

  it("reuses the job state enum by $ref", () => {
    const ref = ((schema("check-run.json")["properties"] as Rec)["state"] as Rec)["$ref"];
    expect(ref).toBe("job.json#/properties/state");
  });
});

describe("finding model fields", () => {
  it("accepts the extended example and legacy payloads", () => {
    expect(validate("finding", finding).ok).toBe(true);
    const legacy = Object.fromEntries(
      Object.entries(finding).filter(([k]) => !["ruleId", "ruleVersion", "reason", "documentKey", "relatedUniqueIds"].includes(k)),
    );
    expect(validate("finding", legacy).ok).toBe(true);
  });

  it("reason enum equals the check-core row reasons", () => {
    const props = schema("finding.json")["properties"] as Rec;
    expect((props["reason"] as { enum: string[] }).enum).toEqual([...REASON_CODES]);
  });

  it.each([
    ["unknown property", { extra: 1 }],
    ["unknown reason", { reason: "OTHER" }],
    ["21 related ids", { relatedUniqueIds: Array.from({ length: 21 }, (_, i) => `u${i}`) }],
  ])("rejects %s", (_n, patch) => {
    expect(validate("finding", { ...finding, ...patch }).ok).toBe(false);
  });
});

describe("check run operations", () => {
  it.each(["shared.getCheckRun", "shared.listCheckRuns"] as const)(
    "accepts %s command, success and error frames at both IPC boundaries",
    (method) => {
      const id = "00000000-0000-4000-8000-000000000013";
      const envelope = { bridgeVersion: 1, requestId: id, rendererSessionId: id, method };
      const path = method === "shared.getCheckRun" ? { projectId: id, runId: id } : { projectId: id };
      const command = { ...envelope, timeoutMs: 1000, payload: { path } };
      const result = method === "shared.getCheckRun" ? run : read("check-run-list.json");
      const success = { ...envelope, ok: true, statusCode: 200, result };
      const failure = {
        ...envelope, ok: false, statusCode: 403,
        error: { code: "CAPABILITY_NOT_ENABLED", message: "Unavailable", correlationId: id, retryable: false },
      };
      for (const check of [validate, validateBrowser]) {
        expect(check("desktop-command", command).ok).toBe(true);
        expect(check("desktop-result", success).ok).toBe(true);
        expect(check("desktop-result", failure).ok).toBe(true);
        expect(check("desktop-command", { ...command, payload: { path: {} } }).ok).toBe(false);
        expect(check("desktop-result", { ...success, result: { extra: true } }).ok).toBe(false);
      }
    },
  );

  it("registers getCheckRun and listCheckRuns as non-mutating shared methods", () => {
    for (const m of ["shared.getCheckRun", "shared.listCheckRuns"]) {
      const e = (BRIDGE_REGISTRY as Record<string, { mutation: boolean }>)[m];
      expect(e?.mutation).toBe(false);
    }
  });
});
