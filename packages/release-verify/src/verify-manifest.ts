import { createPublicKey, verify, type KeyObject } from "node:crypto";
import { validate } from "@mach-bim/contracts";

export interface ReleaseArtifact {
  role: "DESKTOP" | "AGENT" | "ADDIN";
  version: string;
  runtime: string;
  runtimeVersion: string;
  sha256: string;
  downloadUrl: string;
  expectedPublisher: string;
  revitMajor: number | null;
}

export interface ReleaseManifest {
  manifestVersion: 1;
  releaseId: string;
  channel: "DEV" | "PILOT" | "STABLE";
  issuedAt: string;
  bridgeVersion: 1;
  revitWireVersion: "2.1";
  electronVersion: string;
  chromiumVersion: string;
  nodeVersion: string;
  agentChannelVersion: 1;
  dbCompatibility: { minimumSchema: number; maximumSchema: number; rollbackSafe: boolean };
  artifacts: ReleaseArtifact[];
  signatureKeyId: string;
  detachedSignatureUrl: string;
}

export type VerifyFailureCode =
  | "MANIFEST_MALFORMED"
  | "SIGNATURE_KEY_NOT_PINNED"
  | "SIGNATURE_INVALID"
  | "SCHEMA_INVALID"
  | "ROLE_NOT_UNIQUE"
  | "ADDIN_REVIT_MAJOR_DUPLICATE"
  | "DB_SCHEMA_RANGE_INVALID"
  | "URL_NOT_HTTPS"
  | "URL_HOST_UNTRUSTED";

export interface VerifyManifestInput {
  manifestBytes: Uint8Array;
  signature: Uint8Array;
  pinnedKeys: Record<string, KeyObject | string>;
  trustedFeedHosts: string[];
}

export type VerifyResult =
  | { ok: true; manifest: ReleaseManifest }
  | { ok: false; code: VerifyFailureCode; reason: string };

function fail(code: VerifyFailureCode, reason: string): VerifyResult {
  return { ok: false, code, reason };
}

/** Reads only `signatureKeyId` from untrusted bytes; nothing else is used before the signature check. */
function readKeyId(manifestBytes: Uint8Array): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes));
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const id = (parsed as { signatureKeyId?: unknown }).signatureKeyId;
  return typeof id === "string" ? id : undefined;
}

function checkSignature(key: KeyObject | string, bytes: Uint8Array, signature: Uint8Array): boolean {
  try {
    const keyObject = typeof key === "string" ? createPublicKey(key) : key;
    if (keyObject.asymmetricKeyType !== "ed25519") return false;
    return verify(null, bytes, keyObject, signature);
  } catch {
    return false;
  }
}

function checkUrl(url: string, field: string, trustedHosts: Set<string>): VerifyResult | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return fail("URL_NOT_HTTPS", `${field} is not a valid URL`);
  }
  if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") {
    return fail("URL_NOT_HTTPS", `${field} must be a plain https: URL`);
  }
  if (!trustedHosts.has(parsed.hostname)) {
    return fail("URL_HOST_UNTRUSTED", `${field} host ${parsed.hostname} is not a trusted feed host`);
  }
  return undefined;
}

export function verifyManifest(input: VerifyManifestInput): VerifyResult {
  const { manifestBytes, signature, pinnedKeys, trustedFeedHosts } = input;

  // 1. Signature over the exact bytes, before trusting any other field.
  const keyId = readKeyId(manifestBytes);
  if (keyId === undefined) return fail("MANIFEST_MALFORMED", "manifest is not a JSON object with a signatureKeyId");
  if (!Object.hasOwn(pinnedKeys, keyId)) {
    return fail("SIGNATURE_KEY_NOT_PINNED", `signature key ${keyId} is not pinned`);
  }
  const key = pinnedKeys[keyId];
  if (key === undefined || !checkSignature(key, manifestBytes, signature)) {
    return fail("SIGNATURE_INVALID", "manifest signature does not verify against the pinned key");
  }

  // 2. Schema.
  const data: unknown = JSON.parse(new TextDecoder().decode(manifestBytes));
  const schema = validate("desktop-release-manifest", data);
  if (!schema.ok) {
    const first = schema.errors[0];
    return fail("SCHEMA_INVALID", first ? `${first.path || "/"}: ${first.message}` : "schema validation failed");
  }
  const manifest = data as ReleaseManifest;

  // 3. Domain rules.
  for (const role of ["DESKTOP", "AGENT"] as const) {
    const count = manifest.artifacts.filter((a) => a.role === role).length;
    if (count !== 1) return fail("ROLE_NOT_UNIQUE", `expected exactly one ${role} artifact, found ${count}`);
  }
  const majors = new Set<number | null>();
  for (const a of manifest.artifacts) {
    if (a.role !== "ADDIN") continue;
    if (majors.has(a.revitMajor)) {
      return fail("ADDIN_REVIT_MAJOR_DUPLICATE", `multiple ADDIN artifacts for revitMajor ${String(a.revitMajor)}`);
    }
    majors.add(a.revitMajor);
  }
  const { minimumSchema, maximumSchema } = manifest.dbCompatibility;
  if (minimumSchema > maximumSchema) {
    return fail("DB_SCHEMA_RANGE_INVALID", `minimumSchema ${minimumSchema} exceeds maximumSchema ${maximumSchema}`);
  }

  // 4. Feed trust.
  const hosts = new Set(trustedFeedHosts.map((h) => h.toLowerCase()));
  for (const [i, a] of manifest.artifacts.entries()) {
    const bad = checkUrl(a.downloadUrl, `artifacts[${i}].downloadUrl`, hosts);
    if (bad) return bad;
  }
  return checkUrl(manifest.detachedSignatureUrl, "detachedSignatureUrl", hosts) ?? { ok: true, manifest };
}
