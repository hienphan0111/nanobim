import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { verifyManifest } from "./index.js";

const EXAMPLE = JSON.parse(
  readFileSync(new URL("../../../docs/prd/contracts/examples/desktop-release-manifest.json", import.meta.url), "utf8"),
) as Record<string, any>; // eslint-disable-line -- test-only mutation of fixture JSON

const HOST = "updates.example.test";
const KEY_ID = "release-2026";
const pair = generateKeyPairSync("ed25519");
const other = generateKeyPairSync("ed25519");

function manifest(edit: (m: Record<string, any>) => void = () => {}): Record<string, any> {
  const m = structuredClone(EXAMPLE);
  m.signatureKeyId = KEY_ID;
  for (const a of m.artifacts) a.downloadUrl = `https://${HOST}/releases/${a.role.toLowerCase()}`;
  m.detachedSignatureUrl = `https://${HOST}/releases/manifest.sig`;
  edit(m);
  return m;
}

function run(m: Record<string, unknown>, signer: KeyObject = pair.privateKey, pinned: Record<string, KeyObject | string> = { [KEY_ID]: pair.publicKey }) {
  const bytes = Buffer.from(JSON.stringify(m));
  return verifyManifest({ manifestBytes: bytes, signature: sign(null, bytes, signer), pinnedKeys: pinned, trustedFeedHosts: [HOST] });
}

describe("verifyManifest", () => {
  it("verifies a correctly signed manifest", () => {
    const r = run(manifest());
    expect(r.ok).toBe(true);
  });

  it("accepts a PEM pinned key", () => {
    const pem = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
    expect(run(manifest(), pair.privateKey, { [KEY_ID]: pem }).ok).toBe(true);
  });

  it("rejects a different key under the same key id", () => {
    expect(run(manifest(), other.privateKey)).toMatchObject({ ok: false, code: "SIGNATURE_INVALID" });
  });

  it("rejects an unpinned key id", () => {
    expect(run(manifest(), pair.privateKey, { another: pair.publicKey })).toMatchObject({ ok: false, code: "SIGNATURE_KEY_NOT_PINNED" });
    expect(run(manifest(), pair.privateKey, {})).toMatchObject({ code: "SIGNATURE_KEY_NOT_PINNED" });
  });

  it("does not treat prototype names as pinned", () => {
    expect(run(manifest((m) => (m.signatureKeyId = "toString")))).toMatchObject({ code: "SIGNATURE_KEY_NOT_PINNED" });
  });

  it("fails when one byte changes after signing", () => {
    const bytes = Buffer.from(JSON.stringify(manifest()));
    const signature = sign(null, bytes, pair.privateKey);
    const tampered = Buffer.from(bytes);
    const at = tampered.indexOf("DEV");
    tampered.writeUInt8(tampered.readUInt8(at) ^ 1, at);
    expect(verifyManifest({ manifestBytes: tampered, signature, pinnedKeys: { [KEY_ID]: pair.publicKey }, trustedFeedHosts: [HOST] })).toMatchObject({ ok: false, code: "SIGNATURE_INVALID" });
  });

  it("rejects malformed bytes", () => {
    const r = verifyManifest({ manifestBytes: Buffer.from("nope"), signature: Buffer.alloc(64), pinnedKeys: {}, trustedFeedHosts: [HOST] });
    expect(r).toMatchObject({ ok: false, code: "MANIFEST_MALFORMED" });
  });

  it("rejects a signed manifest that fails the schema", () => {
    expect(run(manifest((m) => delete m.channel))).toMatchObject({ code: "SCHEMA_INVALID" });
  });

  it("rejects duplicate DESKTOP role", () => {
    expect(run(manifest((m) => m.artifacts.push({ ...m.artifacts[0] })))).toMatchObject({ code: "ROLE_NOT_UNIQUE" });
  });

  it("rejects duplicate ADDIN revitMajor", () => {
    expect(run(manifest((m) => m.artifacts.push({ ...m.artifacts[2] })))).toMatchObject({ code: "ADDIN_REVIT_MAJOR_DUPLICATE" });
  });

  it("allows ADDINs for different revitMajor", () => {
    expect(run(manifest((m) => m.artifacts.push({ ...m.artifacts[2], revitMajor: 2026 }))).ok).toBe(true);
  });

  it("rejects min > max schema", () => {
    expect(run(manifest((m) => (m.dbCompatibility.minimumSchema = 3)))).toMatchObject({ code: "DB_SCHEMA_RANGE_INVALID" });
  });

  it("rejects http URLs", () => {
    expect(run(manifest((m) => (m.artifacts[0].downloadUrl = `http://${HOST}/x`)))).toMatchObject({ code: "URL_NOT_HTTPS" });
    expect(run(manifest((m) => (m.detachedSignatureUrl = `http://${HOST}/x`)))).toMatchObject({ code: "URL_NOT_HTTPS" });
  });

  it("rejects untrusted hosts, including lookalikes and userinfo tricks", () => {
    expect(run(manifest((m) => (m.artifacts[1].downloadUrl = "https://evil.test/x")))).toMatchObject({ code: "URL_HOST_UNTRUSTED" });
    expect(run(manifest((m) => (m.detachedSignatureUrl = `https://${HOST}.evil.test/x`)))).toMatchObject({ code: "URL_HOST_UNTRUSTED" });
    expect(run(manifest((m) => (m.artifacts[1].downloadUrl = `https://${HOST}@evil.test/x`)))).toMatchObject({ code: "URL_NOT_HTTPS" });
    expect(run(manifest((m) => (m.artifacts[1].downloadUrl = `https://evil.test@${HOST}/x`)))).toMatchObject({ code: "URL_NOT_HTTPS" });
  });
});
