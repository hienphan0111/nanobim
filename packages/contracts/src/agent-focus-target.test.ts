import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import { CONTRACTS_DIR, validate } from "./index.js";

const read = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(CONTRACTS_DIR, "examples", name), "utf8")) as Record<string, unknown>;

const good = read("agent-focus-target.json");
const ok = (v: unknown) => validate("agent-focus-target", v).ok;
const without = (o: Record<string, unknown>, ...keys: string[]) =>
  Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

describe("agent-focus-target", () => {
  it("accepts the positive example, whose target context differs from expectedContext", () => {
    expect(ok(good)).toBe(true);
    const target = good["target"] as { context: Record<string, unknown> };
    const expected = good["expectedContext"] as Record<string, unknown>;
    expect(target.context["sessionId"]).not.toBe(expected["sessionId"]);
    expect(target.context["epoch"]).not.toBe(expected["epoch"]);
    expect(target.context["bindingId"]).toBe(expected["bindingId"]);
  });

  it("rejects the negative example (no idempotencyKey)", () => {
    const bad = read("agent-focus-target-invalid.json");
    expect(bad).not.toHaveProperty("idempotencyKey");
    expect(ok(bad)).toBe(false);
  });

  it("rejects an extra property, a non-uuid projectId or idempotencyKey, and a missing target", () => {
    expect(ok({ ...good, extra: 1 })).toBe(false);
    expect(ok({ ...good, projectId: "not-a-uuid" })).toBe(false);
    expect(ok({ ...good, idempotencyKey: "not-a-uuid" })).toBe(false);
    expect(ok(without(good, "target"))).toBe(false);
    expect(ok(without(good, "expectedContext"))).toBe(false);
    expect(ok(without(good, "projectId"))).toBe(false);
  });
});

describe("desktop.focusServerViewpoint payload", () => {
  const bundle = JSON.parse(readFileSync(join(CONTRACTS_DIR, "desktop-bridge.bundled.json"), "utf8")) as {
    entries: { method: string; payloadSchema: object }[];
  };
  const entry = bundle.entries.find((e) => e.method === "desktop.focusServerViewpoint");
  const ajv = new Ajv2020({ strict: false });
  addFormats.default(ajv);
  const check = (v: unknown) => ajv.compile(entry?.payloadSchema ?? {})(v);
  const payload = read("desktop-focus-server-viewpoint.json");

  it("accepts the example", () => {
    expect(entry).toBeDefined();
    expect(check(payload)).toBe(true);
  });

  it("rejects a renderer-supplied target, an extra field and a missing field", () => {
    expect(check({ ...payload, target: good["target"] })).toBe(false);
    expect(check({ ...payload, idempotencyKey: good["idempotencyKey"] })).toBe(false);
    expect(check(without(payload, "expectedContext"))).toBe(false);
    expect(check({ ...payload, viewpointId: "not-a-uuid" })).toBe(false);
  });
});
