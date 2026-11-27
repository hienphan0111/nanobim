import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import { CONTRACTS_DIR, validate } from "./index.js";
import { validate as validateBrowser } from "./browser.js";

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

describe("desktop.focusServerViewpoint frames", () => {
  const command = read("desktop-focus-server-viewpoint.json");
  const success = read("desktop-result-focus-server-viewpoint.json");
  const payload = command["payload"] as Record<string, unknown>;
  const bundle = JSON.parse(readFileSync(join(CONTRACTS_DIR, "desktop-bridge.bundled.json"), "utf8")) as {
    entries: { method: string; payloadSchema: object }[];
  };
  const entry = bundle.entries.find((e) => e.method === "desktop.focusServerViewpoint");
  const ajv = new Ajv2020({ strict: false });
  addFormats.default(ajv);
  const check = (v: unknown) => ajv.compile(entry?.payloadSchema ?? {})(v);
  const errorFrame = {
    bridgeVersion: 1,
    requestId: command["requestId"],
    rendererSessionId: command["rendererSessionId"],
    method: "desktop.focusServerViewpoint",
    ok: false,
    statusCode: 404,
    error: {
      code: "NOT_FOUND",
      message: "viewpoint not found",
      correlationId: "00000000-0000-4000-8000-0000000000f1",
      retryable: false,
    },
  };

  it("validates the command, success and error frames", () => {
    for (const validateFrame of [validate, validateBrowser]) {
      expect(validateFrame("desktop-command", command)).toEqual({ ok: true });
      expect(validateFrame("desktop-result", success)).toEqual({ ok: true });
      expect(validateFrame("desktop-result", errorFrame)).toEqual({ ok: true });
    }
  });

  it("rejects renderer intentId and idempotency headers on the composed command", () => {
    for (const validateFrame of [validate, validateBrowser]) {
      expect(validateFrame("desktop-command", { ...command, intentId: good["idempotencyKey"] }).ok).toBe(false);
      expect(validateFrame("desktop-command", {
        ...command,
        payload: { ...payload, header: { "Idempotency-Key": good["idempotencyKey"] } },
      }).ok).toBe(false);
    }
  });

  it("rejects a command with a target or a malformed success result", () => {
    expect(validate("desktop-command", { ...command, payload: { ...payload, target: good["target"] } }).ok).toBe(false);
    expect(validate("desktop-result", { ...success, result: { state: "APPLIED" } }).ok).toBe(false);
  });

  it("payload rejects a renderer-supplied target, an extra field and a missing field", () => {
    expect(entry).toBeDefined();
    expect(check(payload)).toBe(true);
    expect(check({ ...payload, target: good["target"] })).toBe(false);
    expect(check({ ...payload, idempotencyKey: good["idempotencyKey"] })).toBe(false);
    expect(check(without(payload, "expectedContext"))).toBe(false);
    expect(check({ ...payload, viewpointId: "not-a-uuid" })).toBe(false);
  });
});
