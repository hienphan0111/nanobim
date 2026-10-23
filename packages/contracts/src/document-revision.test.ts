import { readFileSync } from "node:fs";
import { join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import { CONTRACTS_DIR, validate } from "./index.js";
import { BRIDGE_REGISTRY } from "./generated/bridge-registry.js";

const readExample = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(CONTRACTS_DIR, "examples", name), "utf8")) as Record<string, unknown>;

const revision = readExample("document-revision-create.json");
const command = readExample("desktop-command-assets-upload.json");
const result = readExample("desktop-result-assets-upload.json");

describe("document-revision-create", () => {
  it("accepts the synthetic example", () => {
    expect(validate("document-revision-create", revision)).toEqual({ ok: true });
  });

  it("rejects a body without documentId", () => {
    const { documentId: _documentId, ...rest } = revision;
    expect(validate("document-revision-create", rest).ok).toBe(false);
  });

  it("rejects a non-uuid documentId", () => {
    expect(validate("document-revision-create", { ...revision, documentId: "doc-1" }).ok).toBe(false);
  });

  it("requires documentId in the bundled bridge revision body too", () => {
    const bridge = JSON.parse(
      readFileSync(join(CONTRACTS_DIR, "desktop-bridge.bundled.json"), "utf8"),
    ) as { entries: { method: string; payloadSchema: { properties: { body?: object } } }[] };
    const body = bridge.entries.find(
      (entry) => entry.method === "shared.createDocumentRevision",
    )?.payloadSchema.properties.body;
    expect(body).toBeDefined();
    if (body === undefined) throw new Error("Missing bundled revision body");
    const ajv = new Ajv2020({ strict: true });
    addFormats(ajv);
    const validateBody = ajv.compile(body);
    expect(validateBody(revision)).toBe(true);
    const { documentId: _documentId, ...withoutDocumentId } = revision;
    expect(validateBody(withoutDocumentId)).toBe(false);
    expect(validateBody({ ...revision, documentId: "doc-1" })).toBe(false);
  });
});

describe("assets.upload", () => {
  it("is a desktop bridge method", () => {
    expect(BRIDGE_REGISTRY["assets.upload"].target).toBe("desktop");
  });

  it("accepts the command and result examples", () => {
    expect(validate("desktop-command", command)).toEqual({ ok: true });
    expect(validate("desktop-result", result)).toEqual({ ok: true });
  });

  it("rejects result properties such as uploadUrl", () => {
    const body = result["result"] as Record<string, unknown>;
    const withUrl = { ...result, result: { ...body, uploadUrl: "https://s3.example/put?sig=1" } };
    expect(validate("desktop-result", withUrl).ok).toBe(false);
  });

  it("rejects a payload purpose outside the upload-intent enum", () => {
    const payload = command["payload"] as Record<string, unknown>;
    expect(validate("desktop-command", { ...command, payload: { ...payload, purpose: "DOCUMENT" } }).ok).toBe(false);
  });
});
