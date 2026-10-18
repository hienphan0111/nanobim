import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { CONTRACTS_DIR } from "@mach-bim/contracts";
import { checkUploadIntent } from "./upload-intent.js";

const example = JSON.parse(
  readFileSync(`${CONTRACTS_DIR}/examples/upload-intent.json`, "utf8"),
) as Record<string, unknown>;
const policy = { maxBytes: 100, allowedMimeTypes: ["xxxxxxx", "application/pdf"] };
const codes = (o: Record<string, unknown>) =>
  checkUploadIntent({ ...example, ...o }, policy).map((e) => `${e.path}:${e.code}`);

describe("checkUploadIntent", () => {
  it("accepts a valid intent", () => expect(codes({})).toEqual([]));
  it("rejects oversize", () => expect(codes({ sizeBytes: 101 })).toEqual(["/sizeBytes:maxBytes"]));
  it("rejects zero-byte", () => expect(codes({ sizeBytes: 0 })).toEqual(["/sizeBytes:minimum"]));
  it("rejects disallowed MIME", () =>
    expect(codes({ mimeType: "image/png" })).toEqual(["/mimeType:allowedMimeTypes"]));
  it("rejects malformed sha256", () => {
    expect(codes({ sha256: "A".repeat(64) })).toEqual(["/sha256:pattern"]);
    expect(codes({ sha256: "abc" })).toEqual(["/sha256:pattern"]);
  });
  it("returns schema errors before policy checks", () => {
    const errs = checkUploadIntent({ ...example, sizeBytes: 1000, mimeType: 5 }, policy);
    const errCodes = errs.map((e) => e.code);
    expect(errCodes).not.toContain("maxBytes");
    expect(errCodes).not.toContain("allowedMimeTypes");
    expect(errs.length).toBeGreaterThan(0);
  });
});
