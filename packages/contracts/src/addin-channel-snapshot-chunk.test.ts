import { readFileSync } from "node:fs";
import { join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { CONTRACTS_DIR, validate } from "./index.js";

interface Chunk {
  workId: string;
  elements: Record<string, unknown>[];
  final: { coverage: Record<string, unknown> } & Record<string, unknown>;
}
const read = (name: string): unknown => JSON.parse(readFileSync(join(CONTRACTS_DIR, "examples", name), "utf8"));
const readChunk = (name: string): Chunk => read(name) as Chunk;
const chunk = readChunk("addin-channel-snapshot-chunk.json");
const final = readChunk("addin-channel-snapshot-chunk-final.json");
const element = chunk.elements[0]!;
const ok = (v: unknown) => validate("addin-channel-snapshot-chunk", v).ok;
const withFinal = (patch: Record<string, unknown>) => ({ ...final, final: { ...final.final, ...patch } });

const page = (el: unknown) => ({
  snapshotId: chunk.workId,
  state: "COMPLETE",
  epochStart: 0,
  epochEnd: 0,
  scopeHash: "a".repeat(64),
  nextCursor: null,
  elements: [el],
  coverage: final.final.coverage,
});

describe("addin-channel-snapshot-chunk", () => {
  it("accepts the chunk, final chunk and reply examples", () => {
    expect(ok(chunk)).toBe(true);
    expect(ok(final)).toBe(true);
  });

  it("defines the {continue: boolean} reply in $defs", () => {
    const schema = JSON.parse(readFileSync(join(CONTRACTS_DIR, "schemas", "addin-channel-snapshot-chunk.json"), "utf8")) as { $defs: object };
    const reply = new Ajv2020({ strict: true }).compile({ $ref: "#/$defs/reply", $defs: schema.$defs });
    expect(reply(read("addin-channel-snapshot-chunk-reply.json"))).toBe(true);
    expect(reply({ continue: false })).toBe(true);
    for (const bad of [{ continue: "true" }, { continue: 1 }, {}, { continue: true, extra: 1 }]) expect(reply(bad)).toBe(false);
  });

  it("accepts 0 and 200 elements and every terminal state", () => {
    expect(ok({ ...chunk, elements: [] })).toBe(true);
    expect(ok({ ...chunk, elements: Array(200).fill(element) })).toBe(true);
    for (const state of ["COMPLETE", "PARTIAL", "STALE", "FAILED"]) expect(ok(withFinal({ state }))).toBe(true);
  });

  it.each([
    ["root unknown member", { ...chunk, extra: 1 }],
    ["201 elements", { ...chunk, elements: Array(201).fill(element) }],
    ["negative seq", { ...chunk, seq: -1 }],
    ["fractional seq", { ...chunk, seq: 1.5 }],
    ["non-uuid workId", { ...chunk, workId: "nope" }],
    ["final READING", withFinal({ state: "READING" })],
    ["final QUEUED", withFinal({ state: "QUEUED" })],
    ["negative epochEnd", withFinal({ epochEnd: -1 })],
    ["final unknown member", withFinal({ extra: 1 })],
    ["coverage unknown member", withFinal({ coverage: { ...final.final.coverage, extra: 1 } })],
    ["element unknown member", { ...chunk, elements: [{ ...element, extra: 1 }] }],
  ])("rejects %s", (_n, v) => {
    expect(ok(v)).toBe(false);
  });

  it("requires every member and every final member", () => {
    for (const key of Object.keys(chunk)) {
      expect(ok(Object.fromEntries(Object.entries(chunk).filter(([k]) => k !== key)))).toBe(false);
    }
    for (const key of Object.keys(final.final)) {
      const rest = Object.fromEntries(Object.entries(final.final).filter(([k]) => k !== key));
      expect(ok({ ...final, final: rest })).toBe(false);
    }
  });

  it("validates elements exactly like snapshot-page", () => {
    const bad = [
      { ...element, extra: 1 },
      { uniqueId: "u" },
      { ...element, parameters: [{ parameterIdentity: "p", value: [] }] },
      { ...element, linkInstancePath: [1] },
    ];
    for (const el of [element, ...bad]) {
      expect(ok({ ...chunk, elements: [el] })).toBe(validate("snapshot-page", page(el)).ok);
    }
    expect(validate("snapshot-page", page(element)).ok).toBe(true);
    expect(validate("snapshot-page", page(bad[0])).ok).toBe(false);
  });
});
