import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { checkUpgrade, hashStream, verifyArtifact } from "./index.js";
import type { ReleaseManifest } from "./index.js";

import EXAMPLE from "../../../docs/prd/contracts/examples/desktop-release-manifest.json";

function manifest(desktopVersion = "1.4.0", db = { minimumSchema: 3, maximumSchema: 5, rollbackSafe: false }): ReleaseManifest {
  const m = structuredClone(EXAMPLE) as ReleaseManifest;
  for (const a of m.artifacts) if (a.role === "DESKTOP") a.version = desktopVersion;
  m.dbCompatibility = db;
  return m;
}

const installed = { desktopVersion: "1.4.0", bridgeVersion: 1, dbSchema: 4 };

describe("hashStream", () => {
  it("matches crypto.createHash for a multi-chunk stream", async () => {
    const chunks = [Buffer.alloc(70_000, 0x12), Buffer.from([0xff]), Buffer.alloc(12_345, 0xab)];
    const expected = createHash("sha256").update(Buffer.concat(chunks)).digest("hex");
    expect(await hashStream(Readable.from(chunks))).toBe(expected);
  });
});

describe("verifyArtifact", () => {
  const body = Buffer.from("installer-bytes");
  const withHash = (hash: string) => {
    const m = manifest();
    const addin = m.artifacts.find((a) => a.role === "ADDIN");
    const desktop = m.artifacts.find((a) => a.role === "DESKTOP");
    if (!addin || !desktop) throw new Error("fixture");
    desktop.sha256 = hash;
    addin.sha256 = hash.toUpperCase();
    return { m, revit: addin.revitMajor };
  };
  const good = createHash("sha256").update(body).digest("hex");

  it("accepts a matching artifact", async () => {
    const { m } = withHash(good);
    expect(await verifyArtifact(m, "DESKTOP", null, Readable.from([body]))).toEqual({ ok: true });
  });

  it("matches hashes case-insensitively and selects ADDIN by revitMajor", async () => {
    const { m, revit } = withHash(good);
    expect(await verifyArtifact(m, "ADDIN", revit, Readable.from([body]))).toEqual({ ok: true });
  });

  it("rejects a tampered artifact", async () => {
    const { m } = withHash(good);
    const r = await verifyArtifact(m, "DESKTOP", null, Readable.from([Buffer.from("tampered")]));
    expect(r).toMatchObject({ ok: false, code: "ARTIFACT_HASH_MISMATCH" });
  });

  it("rejects unknown role/revitMajor", async () => {
    const { m } = withHash(good);
    expect(await verifyArtifact(m, "ADDIN", 1999, Readable.from([body]))).toMatchObject({ ok: false, code: "ARTIFACT_NOT_IN_MANIFEST" });
    expect(await verifyArtifact(m, "DESKTOP", 2025, Readable.from([body]))).toMatchObject({ ok: false, code: "ARTIFACT_NOT_IN_MANIFEST" });
  });
});

describe("checkUpgrade", () => {
  it("rejects a downgrade", () => {
    expect(checkUpgrade({ installed, manifest: manifest("1.3.9") })).toMatchObject({ ok: false, code: "DOWNGRADE_REJECTED" });
  });

  it("compares numerically: 1.10.0 > 1.9.0", () => {
    expect(checkUpgrade({ installed: { ...installed, desktopVersion: "1.9.0" }, manifest: manifest("1.10.0") })).toEqual({ ok: true, upToDate: false, rollbackSafe: false });
    expect(checkUpgrade({ installed: { ...installed, desktopVersion: "1.10.0" }, manifest: manifest("1.9.0") })).toMatchObject({ code: "DOWNGRADE_REJECTED" });
  });

  it("treats a prerelease as older than its release", () => {
    expect(checkUpgrade({ installed, manifest: manifest("1.4.0-rc.1") })).toMatchObject({ code: "DOWNGRADE_REJECTED" });
    expect(checkUpgrade({ installed: { ...installed, desktopVersion: "1.4.0-rc.1" }, manifest: manifest("1.4.0") })).toEqual({ ok: true, upToDate: false, rollbackSafe: false });
  });

  it("returns upToDate for equal versions", () => {
    expect(checkUpgrade({ installed, manifest: manifest("1.4.0") })).toEqual({ ok: true, upToDate: true, rollbackSafe: false });
  });

  it.each([
    ["9007199254740993.0.0", "9007199254740992.0.0"],
    ["1.9007199254740993.0", "1.9007199254740992.0"],
    ["1.4.9007199254740993", "1.4.9007199254740992"],
    ["1.4.0-9007199254740993", "1.4.0-9007199254740992"],
  ])("rejects a downgrade from %s to %s without rounding", (current, next) => {
    expect(checkUpgrade({ installed: { ...installed, desktopVersion: current }, manifest: manifest(next) })).toMatchObject({ code: "DOWNGRADE_REJECTED" });
    expect(checkUpgrade({ installed: { ...installed, desktopVersion: next }, manifest: manifest(current) })).toEqual({ ok: true, upToDate: false, rollbackSafe: false });
  });

  it.each(["1.4.0-01", "1.4.0-rc.01", "1.4.0\n"])("rejects malformed semver %j on either side", (version) => {
    expect(checkUpgrade({ installed, manifest: manifest(version) })).toMatchObject({ code: "VERSION_INVALID" });
    expect(checkUpgrade({ installed: { ...installed, desktopVersion: version }, manifest: manifest() })).toMatchObject({ code: "VERSION_INVALID" });
  });

  it("ignores build metadata and accepts leading zeroes in nonnumeric identifiers", () => {
    expect(checkUpgrade({ installed: { ...installed, desktopVersion: "1.4.0-01a+001" }, manifest: manifest("1.4.0-01a+002") })).toEqual({ ok: true, upToDate: true, rollbackSafe: false });
  });

  it("rejects a bridge version mismatch", () => {
    expect(checkUpgrade({ installed: { ...installed, bridgeVersion: 2 }, manifest: manifest("1.5.0") })).toMatchObject({ code: "INCOMPATIBLE_VERSION" });
  });

  it("rejects a DB schema outside the range", () => {
    expect(checkUpgrade({ installed: { ...installed, dbSchema: 6 }, manifest: manifest("1.5.0") })).toMatchObject({ code: "INCOMPATIBLE_VERSION" });
    expect(checkUpgrade({ installed: { ...installed, dbSchema: 2 }, manifest: manifest("1.5.0") })).toMatchObject({ code: "INCOMPATIBLE_VERSION" });
  });

  it("never lets rollbackSafe waive the schema range", () => {
    const safe = manifest("1.5.0", { minimumSchema: 1, maximumSchema: 2, rollbackSafe: true });
    expect(checkUpgrade({ installed: { ...installed, dbSchema: 5 }, manifest: safe })).toMatchObject({ ok: false, code: "INCOMPATIBLE_VERSION" });
    expect(checkUpgrade({ installed: { ...installed, dbSchema: 2 }, manifest: safe })).toEqual({ ok: true, upToDate: false, rollbackSafe: true });
    expect(checkUpgrade({ installed: { ...installed, bridgeVersion: 2, dbSchema: 2 }, manifest: safe })).toMatchObject({ code: "INCOMPATIBLE_VERSION" });
  });

  it("rejects non-semver versions", () => {
    expect(checkUpgrade({ installed: { ...installed, desktopVersion: "latest" }, manifest: manifest("1.5.0") })).toMatchObject({ code: "VERSION_INVALID" });
    expect(checkUpgrade({ installed, manifest: manifest("1.5") })).toMatchObject({ code: "VERSION_INVALID" });
  });
});
