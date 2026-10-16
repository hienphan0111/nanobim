import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifyManifest } from "./index.js";

import EXAMPLE from "../../../docs/prd/contracts/examples/desktop-release-manifest.json";

type FixtureManifest = typeof EXAMPLE;

function artifact(m: FixtureManifest, role: string): FixtureManifest["artifacts"][number] {
  const found = m.artifacts.find((a) => a.role === role);
  if (!found) throw new Error(`Fixture is missing ${role}`);
  return found;
}

const HOST = "updates.example.test";
const KEY_ID = "release-2026";
const pair = generateKeyPairSync("ed25519");
const other = generateKeyPairSync("ed25519");

function manifest(edit: (m: FixtureManifest) => void = () => {}): FixtureManifest {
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
    expect(r).toEqual({ ok: true, manifest: manifest() });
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
    const { channel, ...missingChannel } = manifest();
    expect(channel).toBe("DEV");
    expect(run(missingChannel)).toMatchObject({ code: "SCHEMA_INVALID" });
  });

  it("checks the signature before schema or domain validation", () => {
    expect(run({ ...manifest(), channel: "UNKNOWN" }, other.privateKey)).toMatchObject({ code: "SIGNATURE_INVALID" });
    expect(run(manifest((m) => (m.dbCompatibility.minimumSchema = 3)), other.privateKey)).toMatchObject({ code: "SIGNATURE_INVALID" });
  });

  it("rejects malformed pinned PEM keys without throwing", () => {
    expect(run(manifest(), pair.privateKey, { [KEY_ID]: "not a PEM key" })).toMatchObject({ code: "SIGNATURE_INVALID" });
  });

  it("rejects a valid signature made with a non-Ed25519 pinned key", () => {
    const ec = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    expect(run(manifest(), ec.privateKey, { [KEY_ID]: ec.publicKey })).toMatchObject({ code: "SIGNATURE_INVALID" });
  });

  it.each(["DESKTOP", "AGENT"])("rejects duplicate %s role", (role) => {
    expect(run(manifest((m) => m.artifacts.push({ ...artifact(m, role) })))).toMatchObject({ code: "ROLE_NOT_UNIQUE" });
  });

  it.each(["DESKTOP", "AGENT"])("rejects missing %s role even with enough artifacts", (role) => {
    expect(run(manifest((m) => {
      const a = artifact(m, role);
      a.role = "ADDIN";
      a.revitMajor = 2026;
    }))).toMatchObject({ code: "ROLE_NOT_UNIQUE" });
  });

  it("rejects duplicate ADDIN revitMajor", () => {
    expect(run(manifest((m) => m.artifacts.push({ ...artifact(m, "ADDIN") })))).toMatchObject({ code: "ADDIN_REVIT_MAJOR_DUPLICATE" });
  });

  it("allows ADDINs for different revitMajor", () => {
    expect(run(manifest((m) => m.artifacts.push({ ...artifact(m, "ADDIN"), revitMajor: 2026 }))).ok).toBe(true);
  });

  it("rejects min > max schema", () => {
    expect(run(manifest((m) => (m.dbCompatibility.minimumSchema = 3)))).toMatchObject({ code: "DB_SCHEMA_RANGE_INVALID" });
  });

  it("rejects http URLs", () => {
    expect(run(manifest((m) => (artifact(m, "DESKTOP").downloadUrl = `http://${HOST}/x`)))).toMatchObject({ code: "URL_NOT_HTTPS" });
    expect(run(manifest((m) => (m.detachedSignatureUrl = `http://${HOST}/x`)))).toMatchObject({ code: "URL_NOT_HTTPS" });
  });

  it("rejects untrusted hosts, including lookalikes and userinfo tricks", () => {
    expect(run(manifest((m) => (artifact(m, "AGENT").downloadUrl = "https://evil.test/x")))).toMatchObject({ code: "URL_HOST_UNTRUSTED" });
    expect(run(manifest((m) => (m.detachedSignatureUrl = `https://${HOST}.evil.test/x`)))).toMatchObject({ code: "URL_HOST_UNTRUSTED" });
    expect(run(manifest((m) => (artifact(m, "AGENT").downloadUrl = `https://${HOST}@evil.test/x`)))).toMatchObject({ code: "URL_NOT_HTTPS" });
    expect(run(manifest((m) => (artifact(m, "AGENT").downloadUrl = `https://evil.test@${HOST}/x`)))).toMatchObject({ code: "URL_NOT_HTTPS" });
  });
});
