import { createHash } from "node:crypto";
import type { ReleaseArtifact, ReleaseManifest } from "./verify-manifest.js";

export type ArtifactFailureCode = "ARTIFACT_HASH_MISMATCH" | "ARTIFACT_NOT_IN_MANIFEST";

export type ArtifactResult = { ok: true } | { ok: false; code: ArtifactFailureCode; reason: string };

export type UpgradeFailureCode = "DOWNGRADE_REJECTED" | "INCOMPATIBLE_VERSION" | "VERSION_INVALID";

export interface InstalledState {
  desktopVersion: string;
  bridgeVersion: number;
  dbSchema: number;
}

export interface CheckUpgradeInput {
  installed: InstalledState;
  manifest: ReleaseManifest;
}

export type UpgradeResult =
  | { ok: true; upToDate: boolean; rollbackSafe: boolean }
  | { ok: false; code: UpgradeFailureCode; reason: string };

/** Lowercase hex SHA-256 of a stream, hashed chunk by chunk without buffering the whole input. */
export async function hashStream(readable: AsyncIterable<Uint8Array | string>): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of readable) hash.update(chunk);
  return hash.digest("hex");
}

export async function verifyArtifact(
  manifest: ReleaseManifest,
  role: ReleaseArtifact["role"],
  revitMajor: number | null,
  readable: AsyncIterable<Uint8Array | string>,
): Promise<ArtifactResult> {
  const entry = manifest.artifacts.find((a) => a.role === role && a.revitMajor === revitMajor);
  if (!entry) {
    return { ok: false, code: "ARTIFACT_NOT_IN_MANIFEST", reason: `No ${role} artifact for revitMajor ${String(revitMajor)} in manifest` };
  }
  const actual = await hashStream(readable);
  if (actual !== entry.sha256.toLowerCase()) {
    return { ok: false, code: "ARTIFACT_HASH_MISMATCH", reason: `${role} SHA-256 does not match the manifest` };
  }
  return { ok: true };
}

interface Semver {
  core: [bigint, bigint, bigint];
  pre: string[];
}

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function parseSemver(version: string): Semver | undefined {
  const m = SEMVER.exec(version);
  if (!m) return undefined;
  const [, major, minor, patch, prerelease] = m;
  if (major === undefined || minor === undefined || patch === undefined) return undefined;
  const pre = prerelease ? prerelease.split(".") : [];
  if (pre.some((identifier) => /^0\d+$/.test(identifier))) return undefined;
  // Semver numeric identifiers can exceed Number's exact integer range.
  return { core: [BigInt(major), BigInt(minor), BigInt(patch)], pre };
}

function comparePre(a: string[], b: string[]): number {
  // A release outranks any of its prereleases.
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i];
    const y = b[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) {
      const xValue = BigInt(x);
      const yValue = BigInt(y);
      if (xValue !== yValue) return xValue < yValue ? -1 : 1;
    } else if (xn !== yn) {
      return xn ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

function compareSemver(a: Semver, b: Semver): number {
  for (const i of [0, 1, 2] as const) {
    const x = a.core[i];
    const y = b.core[i];
    if (x !== y) return x < y ? -1 : 1;
  }
  return comparePre(a.pre, b.pre);
}

function invalid(reason: string): UpgradeResult {
  return { ok: false, code: "VERSION_INVALID", reason };
}

export function checkUpgrade({ installed, manifest }: CheckUpgradeInput): UpgradeResult {
  const desktop = manifest.artifacts.find((a) => a.role === "DESKTOP");
  if (!desktop) return invalid("Manifest has no DESKTOP artifact");
  const next = parseSemver(desktop.version);
  if (!next) return invalid(`Manifest DESKTOP version is not semver: ${desktop.version}`);
  const current = parseSemver(installed.desktopVersion);
  if (!current) return invalid(`Installed desktop version is not semver: ${installed.desktopVersion}`);

  const order = compareSemver(next, current);
  if (order < 0) {
    return { ok: false, code: "DOWNGRADE_REJECTED", reason: `Manifest ${desktop.version} is older than installed ${installed.desktopVersion}` };
  }

  if (installed.bridgeVersion !== manifest.bridgeVersion) {
    return { ok: false, code: "INCOMPATIBLE_VERSION", reason: `Bridge version ${installed.bridgeVersion} differs from manifest ${manifest.bridgeVersion}` };
  }
  const { minimumSchema, maximumSchema, rollbackSafe } = manifest.dbCompatibility;
  if (installed.dbSchema < minimumSchema || installed.dbSchema > maximumSchema) {
    return { ok: false, code: "INCOMPATIBLE_VERSION", reason: `DB schema ${installed.dbSchema} is outside [${minimumSchema}, ${maximumSchema}]` };
  }

  // rollbackSafe never waives compatibility; it only tells the updater whether a later rollback is allowed.
  return { ok: true, upToDate: order === 0, rollbackSafe };
}
