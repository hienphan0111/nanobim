import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CONTRACTS_DIR, validate } from "./index.js";

type Rec = Record<string, unknown>;
const read = (name: string): Rec =>
  JSON.parse(readFileSync(join(CONTRACTS_DIR, "examples", name), "utf8")) as Rec;
const schema = (name: string): Rec =>
  JSON.parse(readFileSync(join(CONTRACTS_DIR, "schemas", name), "utf8")) as Rec;
const without = (o: Rec, ...keys: string[]): Rec =>
  Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

const create = read("model-snapshot-create.json");
const put = read("model-snapshot-page-put.json");
const complete = read("model-snapshot.json");
const receiving = read("model-snapshot-receiving.json");
const element = (put["elements"] as Rec[])[0] as Rec;

describe("model-snapshot-create", () => {
  const ok = (v: unknown) => validate("model-snapshot-create", v).ok;

  it("accepts the example and both final states", () => {
    expect(ok(create)).toBe(true);
    expect(ok({ ...create, state: "PARTIAL" })).toBe(true);
  });

  it("rejects the negative example (state READING)", () => {
    expect(read("model-snapshot-create-invalid.json")["state"]).toBe("READING");
    expect(ok(read("model-snapshot-create-invalid.json"))).toBe(false);
  });

  it.each([
    ["state RECEIVING", { ...create, state: "RECEIVING" }],
    ["elementCount 10001", { ...create, elementCount: 10001 }],
    ["pageCount 0", { ...create, pageCount: 0 }],
    ["pageCount 1001", { ...create, pageCount: 1001 }],
    ["negative epochStart", { ...create, epochStart: -1 }],
    ["empty fields", { ...create, fields: [] }],
    ["101 fields", { ...create, fields: Array.from({ length: 101 }, (_, i) => `builtin:F${i}`) }],
    ["empty field name", { ...create, fields: [""] }],
    ["unknown member", { ...create, extra: 1 }],
    ["coverage with an extra member", { ...create, coverage: { ...(create["coverage"] as Rec), extra: 1 } }],
    ["scope without scopeHash", { ...create, scope: without(create["scope"] as Rec, "scopeHash") }],
    ["context without bindingId", { ...create, context: without(create["context"] as Rec, "bindingId") }],
  ])("rejects %s", (_n, v) => {
    expect(ok(v)).toBe(false);
  });

  it.each(["context", "scope", "fields", "state", "epochStart", "epochEnd", "coverage", "elementCount", "pageCount"])(
    "rejects a body without %s",
    (key) => {
      expect(ok(without(create, key))).toBe(false);
    },
  );

  it("accepts the bounds elementCount 10000 and pageCount 1000", () => {
    expect(ok({ ...create, elementCount: 10000, pageCount: 1000 })).toBe(true);
  });
});

describe("model-snapshot-page-put", () => {
  const ok = (v: unknown) => validate("model-snapshot-page-put", v).ok;

  it("accepts the example, an empty page and 200 elements", () => {
    expect(ok(put)).toBe(true);
    expect(ok({ elements: [] })).toBe(true);
    expect(ok({ elements: Array.from({ length: 200 }, () => element) })).toBe(true);
  });

  it("rejects 201 elements, an unknown member and a malformed element", () => {
    expect(ok({ elements: Array.from({ length: 201 }, () => element) })).toBe(false);
    expect(ok({ ...put, extra: 1 })).toBe(false);
    expect(ok({ elements: [without(element, "uniqueId")] })).toBe(false);
    expect(ok({ elements: [{ ...element, extra: 1 }] })).toBe(false);
  });

  it("uses the snapshot-page element by reference", () => {
    const items = ((schema("model-snapshot-page-put.json")["properties"] as Rec)["elements"] as Rec)["items"];
    expect(items).toEqual({ $ref: "snapshot-page.json#/$defs/element" });
  });
});

describe("snapshot-page.json after the $defs refactor", () => {
  it("still accepts its example and an element-bearing page, and keeps rejecting extras", () => {
    const page = read("snapshot-page.json");
    expect(validate("snapshot-page", page).ok).toBe(true);
    expect(validate("snapshot-page", { ...page, elements: [element] }).ok).toBe(true);
    expect(validate("snapshot-page", { ...page, elements: [{ ...element, extra: 1 }] }).ok).toBe(false);
    expect(validate("snapshot-page", { ...page, coverage: { expected: 1, read: 1, unsupported: 1 } }).ok).toBe(false);
    expect(validate("snapshot-page", { ...page, extra: 1 }).ok).toBe(false);
  });
});

describe("model-snapshot", () => {
  const ok = (v: unknown) => validate("model-snapshot", v).ok;

  it("accepts the RECEIVING and COMPLETE examples", () => {
    expect(receiving["state"]).toBe("RECEIVING");
    expect(complete["state"]).toBe("COMPLETE");
    expect(ok(receiving)).toBe(true);
    expect(ok(complete)).toBe(true);
    expect(ok({ ...complete, state: "PARTIAL" })).toBe(true);
  });

  it.each([
    ["state STALE", { ...complete, state: "STALE" }],
    ["uppercase contentSha256", { ...complete, contentSha256: "A".repeat(64) }],
    ["unknown member", { ...complete, extra: 1 }],
    ["pageCount 0", { ...complete, pageCount: 0 }],
    ["non-uuid createdBy", { ...complete, createdBy: "nope" }],
    ["bad completedAt", { ...complete, completedAt: "yesterday" }],
  ])("rejects %s", (_n, v) => {
    expect(ok(v)).toBe(false);
  });

  it("requires every member, nullable ones included", () => {
    for (const key of Object.keys(complete)) expect(ok(without(complete, key))).toBe(false);
    expect(receiving["contentSha256"]).toBeNull();
    expect(receiving["completedAt"]).toBeNull();
  });

  it("defines contentSha256 in the description, and the example hash follows that definition", () => {
    const description = schema("model-snapshot.json")["description"] as string;
    expect(description).toContain("contentSha256");
    expect(description).toContain("ensure_ascii=False");
    expect(description).toContain("uniqueId, documentKey, linkInstancePath, parameters");
    expect(description).toContain("parameterIdentity, value, unit");
    // Compact JSON in the declared key order; JSON.stringify keeps non-ASCII characters as-is.
    const line = (e: Rec): string => {
      const params = (e["parameters"] as Rec[]).map((p) => {
        const o: Rec = { parameterIdentity: p["parameterIdentity"], value: p["value"] };
        if (p["unit"] !== undefined) o["unit"] = p["unit"];
        return o;
      });
      return JSON.stringify({
        uniqueId: e["uniqueId"],
        documentKey: e["documentKey"],
        linkInstancePath: e["linkInstancePath"],
        parameters: params,
      });
    };
    const body = (put["elements"] as Rec[]).map(line).join("\n");
    expect(body).toContain("Cột Ø300");
    expect(createHash("sha256").update(body, "utf8").digest("hex")).toBe(complete["contentSha256"]);
  });
});

describe("desktop.publishSnapshot frames", () => {
  const command = read("desktop-publish-snapshot.json");
  const result = read("desktop-result-publish-snapshot.json");

  it("validates the command frame; it has no intentId, and the payload takes no elements", () => {
    expect(validate("desktop-command", command).ok).toBe(true);
    expect(command).not.toHaveProperty("intentId");
    const payload = command["payload"] as Rec;
    expect(validate("desktop-command", { ...command, intentId: "00000000-0000-4000-8000-000000000999" }).ok).toBe(false);
    expect(validate("desktop-command", { ...command, payload: { ...payload, elements: [] } }).ok).toBe(false);
    expect(validate("desktop-command", { ...command, payload: without(payload, "snapshotId") }).ok).toBe(false);
    expect(validate("desktop-command", { ...command, payload: { ...payload, fields: [] } }).ok).toBe(false);
  });

  it("validates the success frame and an error frame, and rejects a non-snapshot result", () => {
    expect(validate("desktop-result", result).ok).toBe(true);
    expect(validate("desktop-result", { ...result, result: { ...(result["result"] as Rec), state: "STALE" } }).ok).toBe(false);
    const error = {
      bridgeVersion: 1,
      requestId: result["requestId"],
      rendererSessionId: result["rendererSessionId"],
      method: "desktop.publishSnapshot",
      ok: false,
      statusCode: 409,
      error: { code: "SNAPSHOT_STALE", message: "stale", correlationId: "00000000-0000-4000-8000-000000000998", retryable: false },
    };
    expect(validate("desktop-result", error).ok).toBe(true);
  });

  it("validates the shared snapshot method frames", () => {
    const frame = (method: string, statusCode: number, extra: Rec = {}) => ({
      bridgeVersion: 1,
      requestId: result["requestId"],
      rendererSessionId: result["rendererSessionId"],
      method,
      ok: true,
      statusCode,
      result: complete,
      ...extra,
    });
    expect(validate("desktop-result", frame("shared.createModelSnapshot", 201)).ok).toBe(true);
    expect(validate("desktop-result", frame("shared.putModelSnapshotPage", 200)).ok).toBe(true);
    expect(validate("desktop-result", frame("shared.completeModelSnapshot", 200)).ok).toBe(true);
    expect(validate("desktop-result", frame("shared.getModelSnapshot", 200)).ok).toBe(true);
    expect(validate("desktop-result", frame("shared.getModelSnapshot", 201)).ok).toBe(false);
    expect(
      validate("desktop-result", frame("shared.listRulesetVersions", 200, { result: read("ruleset-version-list.json") })).ok,
    ).toBe(true);
  });
});
