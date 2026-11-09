import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, expectTypeOf, it } from "vitest";
import { generateBridgeRegistry, REGISTRY_FILE } from "../scripts/generate-bridge-registry.js";
import { CONTRACTS_DIR } from "./index.js";
import { BRIDGE_REGISTRY, isBridgeMethod } from "./generated/bridge-registry.js";
import type { BridgeCommandPayload, BridgeResult } from "./generated/bridge-registry.js";

describe("bridge registry", () => {
  const entries = Object.values(BRIDGE_REGISTRY);

  it("has 82 entries split shared=60, local=10, desktop=12", () => {
    expect(entries).toHaveLength(82);
    const count = (t: string) => entries.filter((e) => e.target === t).length;
    expect(count("shared")).toBe(60);
    expect(count("local")).toBe(10);
    expect(count("desktop")).toBe(12);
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

  it("exposes local.getViewpointImage as a P3 non-mutating local read", () => {
    const entry = BRIDGE_REGISTRY["local.getViewpointImage"];
    expect(entry.target).toBe("local");
    expect(entry.phase).toBe("P3");
    expect(entry.mutation).toBe(false);
    expect(entry.route).toBe("GET /projects/{projectId}/viewpoints/{viewpointId}/image");
    const result: BridgeResult<"local.getViewpointImage"> = {
      viewpointId: "00000000-0000-4000-8000-0000000000d1",
      mediaType: "image/png",
      sha256: "a".repeat(64),
      byteLength: 1,
      imageUrl: "app://mach-bim/__viewpoint-image/00000000-0000-4000-8000-0000000000d1",
      expiresAt: "2026-01-01T00:00:00Z",
    };
    expect(result.mediaType).toBe("image/png");
  });

  it("exposes the viewpoint bridge entries", () => {
    const create = BRIDGE_REGISTRY["shared.createViewpoint"];
    expect(create.route).toBe("POST /projects/{projectId}/viewpoints");
    expect(create.mutation).toBe(true);
    expect(create.phase).toBe("P3");
    expect(BRIDGE_REGISTRY["shared.getViewpoint"].route).toBe("GET /projects/{projectId}/viewpoints/{viewpointId}");
    expect(BRIDGE_REGISTRY["shared.getViewpoint"].mutation).toBe(false);
    for (const m of ["assets.uploadViewpointImage", "assets.getViewpointImage"] as const) {
      expect(BRIDGE_REGISTRY[m].target).toBe("desktop");
      expect(BRIDGE_REGISTRY[m].route).toBeNull();
      expect(BRIDGE_REGISTRY[m].operationId).toBeNull();
      expect(BRIDGE_REGISTRY[m].phase).toBe("P3");
    }
  });

  it("registers desktop.focusServerViewpoint as a desktop-composed P3 entry", () => {
    const e = BRIDGE_REGISTRY["desktop.focusServerViewpoint"];
    expect(e.target).toBe("desktop");
    expect(e.mutation).toBe(false);
    expect(e.route).toBeNull();
    expect(e.operationId).toBeNull();
    expect(e.phase).toBe("P3");
    expect(e.successStatus).toBe(200);
  });

  it("keeps every bridge entry at SCHEMA_BASELINE_NOT_IMPLEMENTED", () => {
    const bridge = JSON.parse(readFileSync(join(CONTRACTS_DIR, "desktop-bridge.json"), "utf8")) as {
      entries: { method: string; status: string }[];
    };
    expect(bridge.entries.some((e) => e.method === "local.getViewpointImage")).toBe(true);
    for (const m of ["shared.createViewpoint", "shared.getViewpoint", "assets.uploadViewpointImage", "assets.getViewpointImage", "desktop.focusServerViewpoint"]) {
      expect(bridge.entries.some((e) => e.method === m)).toBe(true);
    }
    expect(bridge.entries.filter((e) => e.status !== "SCHEMA_BASELINE_NOT_IMPLEMENTED")).toEqual([]);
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
