import { readFileSync } from "node:fs";
import { join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import { CONTRACTS_DIR, validate } from "./index.js";

const read = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(CONTRACTS_DIR, "examples", name), "utf8")) as Record<string, unknown>;

const example = read("viewpoint-create.json");
const target = example["target"] as Record<string, unknown>;
const ok = (v: unknown) => validate("viewpoint-create", v).ok;
const { context: _context, ...withoutContext } = target;

describe("viewpoint-create", () => {
  it("accepts the example and an empty elementUniqueIds", () => {
    expect(ok(example)).toBe(true);
    expect(ok({ ...example, target: { ...target, elementUniqueIds: [] } })).toBe(true);
  });

  it("rejects the negative example (MANUAL_UPLOAD)", () => {
    expect(read("viewpoint-create-invalid.json")["sourceKind"]).toBe("MANUAL_UPLOAD");
    expect(ok(read("viewpoint-create-invalid.json"))).toBe(false);
  });

  it("accepts a viewpoint.json target with camera and a sheet", () => {
    const camera = {
      eye: { x: 0, y: 0, z: 1 },
      forward: { x: 0, y: 1, z: 0 },
      up: { x: 0, y: 0, z: 1 },
      coordinateSystem: "REVIT_INTERNAL",
      unit: "m",
    };
    expect(ok({ ...example, target: { ...target, camera, sheetUniqueId: "s" } })).toBe(true);
  });

  it.each([
    ["DOCUMENT_CROP", { ...example, sourceKind: "DOCUMENT_CROP" }],
    ["target.context missing", { ...example, target: withoutContext }],
    ["empty viewUniqueId", { ...example, target: { ...target, viewUniqueId: "" } }],
    ["target.elementUniqueIds missing", { ...example, target: { context: target["context"], viewUniqueId: "v" } }],
    ["unknown target member", { ...example, target: { ...target, extra: 1 } }],
    ["uppercase imageSha256", { ...example, imageSha256: "A".repeat(64) }],
    ["63-character imageSha256", { ...example, imageSha256: "a".repeat(63) }],
    ["non-uuid imageRevisionId", { ...example, imageRevisionId: "nope" }],
    ["bad capturedAt", { ...example, capturedAt: "yesterday" }],
    ["id member", { ...example, id: "00000000-0000-4000-8000-000000000005" }],
    ["unknown member", { ...example, extra: 1 }],
    ["missing target", (({ target: _t, ...rest }) => rest)(example)],
    ["missing sourceKind", (({ sourceKind: _s, ...rest }) => rest)(example)],
  ])("rejects %s", (_n, v) => {
    expect(ok(v)).toBe(false);
  });

  it("keeps the viewpoint.json shape unchanged: the full example still validates", () => {
    expect(validate("viewpoint", read("viewpoint.json")).ok).toBe(true);
    expect(validate("viewpoint", { ...read("viewpoint.json"), sourceKind: "MANUAL_UPLOAD" }).ok).toBe(true);
  });
});

describe("issue viewpointId", () => {
  const issue = read("issue.json");
  const withVp = read("issue-viewpoint.json");

  it("accepts an issue without viewpointId (existing example)", () => {
    expect(issue).not.toHaveProperty("viewpointId");
    expect(validate("issue", issue).ok).toBe(true);
  });

  it("accepts an issue with viewpointId and a MODEL source", () => {
    expect(withVp["viewpointId"]).toBeDefined();
    expect((withVp["source"] as { kind: string }).kind).toBe("MODEL");
    expect(validate("issue", withVp).ok).toBe(true);
  });

  it("rejects a non-uuid viewpointId", () => {
    expect(validate("issue", { ...withVp, viewpointId: "nope" }).ok).toBe(false);
  });

  it("validates an issue-list item with viewpointId through the $ref", () => {
    const list = read("issue-list.json");
    const items = list["items"] as unknown[];
    expect(validate("issue-list", { ...list, items: [withVp] }).ok).toBe(true);
    expect(validate("issue-list", { ...list, items: [...items, { ...withVp, viewpointId: "nope" }] }).ok).toBe(false);
  });

  it.each(["shared.createIssue", "shared.getIssue", "shared.transitionIssue", "shared.listIssues"])(
    "%s accepts viewpointId in its standalone bundled response",
    (method) => {
      const bridge = JSON.parse(readFileSync(join(CONTRACTS_DIR, "desktop-bridge.bundled.json"), "utf8")) as {
        entries: { method: string; resultSchema: object }[];
      };
      const entry = bridge.entries.find((entry) => entry.method === method);
      if (!entry) throw new Error(`Missing bridge entry: ${method}`);
      const ajv = new Ajv2020({ strict: true, allowUnionTypes: true });
      addFormats(ajv);
      const check = ajv.compile(entry.resultSchema);
      const result = (item: unknown) => method === "shared.listIssues"
        ? { ...read("issue-list.json"), items: [item] }
        : item;
      expect(check(result(withVp))).toBe(true);
      expect(check(result(issue))).toBe(true);
      expect(check(result({ ...withVp, viewpointId: "nope" }))).toBe(false);
    },
  );
});
