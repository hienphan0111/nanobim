import { readFileSync } from "node:fs";
import { join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { CONTRACTS_DIR } from "@mach-bim/contracts";
import { describe, expect, it } from "vitest";
import {
  buildFindingsQuery,
  initialFindingsState,
  nextFindingsPage,
  setFindingsFilter,
  setFindingsPageSize,
  sortFindings,
  summarizeFindings,
} from "./triage.js";

const spec = readFileSync(join(CONTRACTS_DIR, "openapi.yaml"), "utf8");
const block = spec.slice(spec.indexOf("operationId: listFindings"));
const allowed = [...block.slice(0, block.indexOf("responses:")).matchAll(/- name: (\w+)\n\s+in: query/g)].map(
  (m) => m[1],
);

describe("buildFindingsQuery", () => {
  it("only emits parameters that listFindings declares", () => {
    let s = setFindingsFilter(initialFindingsState(20), { q: "door", status: "FAIL", discipline: "ARC" });
    s = nextFindingsPage(s, "abc");
    const r = buildFindingsQuery(s);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.query).toEqual({ limit: 20, cursor: "abc", q: "door", status: "FAIL", discipline: "ARC" });
    for (const k of Object.keys(r.query)) expect(allowed).toContain(k);
    const ajv = addFormats(new Ajv2020({ strict: false }));
    const validate = ajv.compile({
      type: "object",
      additionalProperties: false,
      properties: {
        cursor: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        q: { type: "string", maxLength: 200 },
        status: { type: "string" },
        discipline: { type: "string" },
      },
    });
    expect(validate(r.query)).toBe(true);
  });

  it("returns FILTER_NOT_SUPPORTED for severity, rule and level filters", () => {
    const s = setFindingsFilter(initialFindingsState(), {
      severities: ["HIGH"],
      ruleVersionIds: ["r"],
      levels: ["L1"],
    });
    expect(buildFindingsQuery(s)).toEqual({
      ok: false,
      code: "FILTER_NOT_SUPPORTED",
      unsupported: ["severities", "ruleVersionIds", "levels"],
    });
  });

  it("treats empty arrays as no filter and clamps the limit", () => {
    const s = setFindingsFilter(initialFindingsState(), { severities: [], levels: [] });
    expect(buildFindingsQuery(s)).toEqual({ ok: true, query: { limit: 50 } });
    expect(setFindingsPageSize(s, 1000).limit).toBe(100);
  });

  it("resets the cursor when a filter or page size changes", () => {
    const paged = nextFindingsPage(initialFindingsState(), "c1");
    expect(setFindingsFilter(paged, { status: "PASS" }).cursor).toBeNull();
    expect(setFindingsPageSize(paged, 10).cursor).toBeNull();
    expect(nextFindingsPage(paged, null)).toBe(paged);
  });
});

describe("sortFindings", () => {
  it("orders by severity then id, stably, without mutating", () => {
    const input = [
      { id: "b", severity: "LOW" as const },
      { id: "z", severity: "CRITICAL" as const },
      { id: "a", severity: "MEDIUM" as const },
      { id: "a", severity: "HIGH" as const },
      { id: "a", severity: "CRITICAL" as const },
    ];
    const copy = [...input];
    expect(sortFindings(input).map((f) => `${f.severity}:${f.id}`)).toEqual([
      "CRITICAL:a",
      "CRITICAL:z",
      "HIGH:a",
      "MEDIUM:a",
      "LOW:b",
    ]);
    expect(input).toEqual(copy);
  });
});

describe("summarizeFindings", () => {
  it("counts the page and labels it partial", () => {
    const s = summarizeFindings([
      { status: "FAIL", severity: "HIGH" },
      { status: "FAIL", severity: "LOW" },
      { status: "PASS", severity: "LOW" },
    ]);
    expect(s.scope).toBe("CURRENT_PAGE");
    expect(s.total).toBe(3);
    expect(s.byStatus).toEqual({ PASS: 1, FAIL: 2, NOT_APPLICABLE: 0, NOT_EVALUATED: 0 });
    expect(s.bySeverity).toEqual({ LOW: 2, MEDIUM: 0, HIGH: 1, CRITICAL: 0 });
  });
});
