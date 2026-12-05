import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CONTRACTS_DIR, validate } from "./index.js";

const example = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(CONTRACTS_DIR, "examples", name), "utf8")) as Record<string, unknown>;

const command = {
  bridgeVersion: 1,
  requestId: "00000000-0000-4000-8000-000000000618",
  rendererSessionId: "00000000-0000-4000-8000-000000000101",
  method: "local.listOpenDocuments",
  timeoutMs: 5000,
  payload: {},
};

describe("local.listOpenDocuments envelopes", () => {
  it("accepts the command with an empty payload and rejects extra payload or intentId", () => {
    expect(validate("desktop-command", command).ok).toBe(true);
    expect(validate("desktop-command", { ...command, payload: { x: 1 } }).ok).toBe(false);
    expect(
      validate("desktop-command", { ...command, intentId: "00000000-0000-4000-8000-000000000001" }).ok,
    ).toBe(false);
  });

  it("accepts a success frame carrying the open-document-list example, without etag", () => {
    const frame = {
      bridgeVersion: 1,
      requestId: command.requestId,
      rendererSessionId: command.rendererSessionId,
      method: "local.listOpenDocuments",
      ok: true,
      statusCode: 200,
      result: example("open-document-list.json"),
    };
    expect(validate("desktop-result", frame).ok).toBe(true);
    expect(validate("desktop-result", { ...frame, etag: "x" }).ok).toBe(false);
    expect(validate("desktop-result", { ...frame, result: { deviceId: "bad", items: [] } }).ok).toBe(false);
    expect(validate("desktop-result", example("desktop-result-list-open-documents.json")).ok).toBe(true);
  });

  it("accepts an error frame for the method", () => {
    const err = example("error.json");
    const frame = {
      bridgeVersion: 1,
      requestId: command.requestId,
      rendererSessionId: command.rendererSessionId,
      method: "local.listOpenDocuments",
      ok: false,
      statusCode: 400,
      error: err,
    };
    expect(validate("desktop-result", frame).ok).toBe(true);
    expect(validate("desktop-result", { ...frame, method: "local.nope" }).ok).toBe(false);
  });

  it("ships the example files with the expected verdicts", () => {
    expect(validate("desktop-command", example("desktop-command-list-open-documents.json")).ok).toBe(true);
    expect(
      validate("desktop-command", example("desktop-command-list-open-documents-payload-invalid.json")).ok,
    ).toBe(false);
  });
});
