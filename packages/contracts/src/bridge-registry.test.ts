import { readFileSync } from "node:fs";
import { describe, expect, expectTypeOf, it } from "vitest";
import { generateBridgeRegistry, REGISTRY_FILE } from "../scripts/generate-bridge-registry.js";
import { BRIDGE_REGISTRY, isBridgeMethod } from "./generated/bridge-registry.js";
import type { BridgeCommandPayload, BridgeResult } from "./generated/bridge-registry.js";

describe("bridge registry", () => {
  const entries = Object.values(BRIDGE_REGISTRY);

  it("has 76 entries split shared=58, local=9, desktop=9", () => {
    expect(entries).toHaveLength(76);
    const count = (t: string) => entries.filter((e) => e.target === t).length;
    expect(count("shared")).toBe(58);
    expect(count("local")).toBe(9);
    expect(count("desktop")).toBe(9);
  });

  it("derives mutation from Idempotency-Key header or non-GET verb", () => {
    expect(BRIDGE_REGISTRY["shared.createIssue"].mutation).toBe(true);
    expect(BRIDGE_REGISTRY["desktop.bootstrap"].mutation).toBe(false);
    expect(entries.some((e) => e.route?.startsWith("GET ") && !e.mutation)).toBe(true);
  });

  it("exposes local.listOpenDocuments as a bridge-only non-mutating local read", () => {
    const entry = BRIDGE_REGISTRY["local.listOpenDocuments"];
    expect(entry.target).toBe("local");
    expect(entry.mutation).toBe(false);
    expect(entry.operationId).toBeNull();
    expect(entry.route).toBeNull();
    const result: BridgeResult<"local.listOpenDocuments"> = { deviceId: "d", items: [] };
    expect(result.items).toEqual([]);
    expectTypeOf<BridgeCommandPayload<"local.listOpenDocuments">>().toEqualTypeOf<Record<string, never>>();
  });

  it("recognises only known bridge methods", () => {
    expect(isBridgeMethod("shared.createIssue")).toBe(true);
    expect(isBridgeMethod("__invalid__")).toBe(false);
    expect(isBridgeMethod(42)).toBe(false);
  });

  it("exposes typed payload and result", () => {
    const payload: BridgeCommandPayload<"links.openExternal"> = { url: "https://example.com" };
    const result: BridgeResult<"links.openExternal"> = { opened: true };
    expect(payload.url).toBe("https://example.com");
    expect(result.opened).toBe(true);
  });

  it("preserves open object fields as dictionaries of unknown values", () => {
    expectTypeOf<BridgeCommandPayload<"drafts.save">["content"]>()
      .toEqualTypeOf<Record<string, unknown>>();
    expectTypeOf<BridgeResult<"drafts.get">["content"]>()
      .toEqualTypeOf<Record<string, unknown>>();
    expectTypeOf<NonNullable<BridgeResult<"shared.getJob">["error"]>["details"]>()
      .toEqualTypeOf<Record<string, unknown> | undefined>();
  });

  it("rejects primitives and extra properties in empty command payloads", () => {
    type EmptyPayload = BridgeCommandPayload<"desktop.bootstrap" | "auth.signIn" | "auth.signOut">;
    expectTypeOf<{}>().toMatchTypeOf<EmptyPayload>();
    expectTypeOf<number>().not.toMatchTypeOf<EmptyPayload>();
    expectTypeOf<string>().not.toMatchTypeOf<EmptyPayload>();
    expectTypeOf<{ unexpected: boolean }>().not.toMatchTypeOf<EmptyPayload>();
  });

  it("matches the committed generated file (no drift from desktop-bridge.json)", async () => {
    expect(readFileSync(REGISTRY_FILE, "utf8")).toBe(await generateBridgeRegistry());
  });
});
