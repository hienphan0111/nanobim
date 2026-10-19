import { createHash, generateKeyPairSync, sign } from "node:crypto";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createUpdater, MAX_MANIFEST_BYTES, MAX_SIGNATURE_BYTES } from "./updater.js";
import type { AutoUpdaterLike, UpdaterDeps, UpdaterResponse } from "./updater.js";
import { SQUIRREL_PACKAGE_NAME } from "./squirrel-package.js";

import EXAMPLE from "../../../../docs/prd/contracts/examples/desktop-release-manifest.json";

const HOST = "updates.example.test";
const KEY_ID = "release-2026";
const MANIFEST_URL = `https://${HOST}/manifest.json`;
const SIG_URL = `https://${HOST}/manifest.sig`;
const ARTIFACT_URL = `https://${HOST}/desktop.nupkg`;
const UPDATES = path.join("/user", "updates");
const RELEASE_ID = "00000000-0000-4000-8000-000000000101";
const pair = generateKeyPairSync("ed25519");
const other = generateKeyPairSync("ed25519");
const PEM = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
const PAYLOAD = Buffer.from("squirrel-package-bytes");

function stream(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  return (async function* () {
    yield bytes.subarray(0, 5);
    yield bytes.subarray(5);
  })();
}

function buildManifest(version: string, sha256 = createHash("sha256").update(PAYLOAD).digest("hex"), edit: (m: Record<string, unknown>) => void = () => {}) {
  const m = structuredClone(EXAMPLE) as typeof EXAMPLE;
  m.signatureKeyId = KEY_ID;
  m.detachedSignatureUrl = SIG_URL;
  for (const a of m.artifacts) a.downloadUrl = `https://${HOST}/${a.role.toLowerCase()}`;
  const desktop = m.artifacts.find((a) => a.role === "DESKTOP")!;
  desktop.version = version;
  desktop.sha256 = sha256;
  desktop.downloadUrl = ARTIFACT_URL;
  edit(m);
  return m;
}

interface Setup {
  manifest?: Record<string, unknown>;
  manifestBytes?: Uint8Array;
  signer?: typeof pair.privateKey;
  signature?: Uint8Array;
  artifact?: Uint8Array;
  deps?: Partial<UpdaterDeps>;
}

function setup(o: Setup = {}) {
  const manifestBytes = o.manifestBytes ?? Buffer.from(JSON.stringify(o.manifest ?? buildManifest("1.1.0")));
  const signature = o.signature ?? sign(null, Buffer.from(JSON.stringify(o.manifest ?? buildManifest("1.1.0"))), o.signer ?? pair.privateKey);
  const files = new Map<string, Uint8Array | string>();
  const dirs = new Set<string>([path.join(UPDATES, "old-release")]);
  const urls: string[] = [];
  const fetch = vi.fn(async (url: string): Promise<UpdaterResponse> => {
    urls.push(url);
    const bytes = url === MANIFEST_URL ? manifestBytes : url === SIG_URL ? signature : url === ARTIFACT_URL ? (o.artifact ?? PAYLOAD) : undefined;
    return bytes ? { ok: true, status: 200, body: stream(bytes) } : { ok: false, status: 404, body: null };
  });
  const listeners: Record<string, () => void> = {};
  const autoUpdater: AutoUpdaterLike = {
    setFeedURL: vi.fn(),
    checkForUpdates: vi.fn(),
    on: vi.fn((event: string, listener: () => void) => {
      listeners[event] = listener;
    }) as AutoUpdaterLike["on"],
    quitAndInstall: vi.fn(),
  };
  const fs: UpdaterDeps["fs"] = {
    mkdir: vi.fn(async (dir: string) => void dirs.add(dir)),
    readdir: vi.fn(async () => ["old-release"]),
    rm: vi.fn(async (target: string) => {
      dirs.delete(target);
      files.delete(target);
    }),
    writeFile: vi.fn(async (file: string, data: string | AsyncIterable<Uint8Array>) => {
      if (typeof data === "string") return void files.set(file, data);
      const parts: Buffer[] = [];
      for await (const c of data) parts.push(Buffer.from(c));
      files.set(file, Buffer.concat(parts));
    }),
    createReadStream: (file: string) => stream(files.get(file) as Uint8Array),
  };
  const deps: UpdaterDeps = {
    fetch,
    fs,
    autoUpdater,
    now: () => 42,
    updatesDir: UPDATES,
    isPackaged: true,
    installed: { desktopVersion: "1.0.0", bridgeVersion: 1, dbSchema: 1 },
    pinnedKeys: { [KEY_ID]: PEM },
    trustedFeedHosts: [HOST],
    manifestUrl: MANIFEST_URL,
    ...o.deps,
  };
  return { updater: createUpdater(deps), fetch, urls, files, dirs, autoUpdater, listeners, fs };
}

const STAGING = path.join(UPDATES, RELEASE_ID);
const FILE = path.join(STAGING, `${SQUIRREL_PACKAGE_NAME}-1.1.0-full.nupkg`);

describe("createUpdater", () => {
  it("stages a verified package, writes RELEASES and only applies on request", async () => {
    const t = setup();
    expect(await t.updater.checkOnce()).toEqual({ status: "STAGED", releaseId: RELEASE_ID, version: "1.1.0" });
    expect(Buffer.from(t.files.get(FILE) as Uint8Array).equals(PAYLOAD)).toBe(true);
    const sha1 = createHash("sha1").update(PAYLOAD).digest("hex").toUpperCase();
    expect(t.files.get(path.join(STAGING, "RELEASES"))).toBe(`${sha1} ${SQUIRREL_PACKAGE_NAME}-1.1.0-full.nupkg ${PAYLOAD.length}\n`);
    expect(t.autoUpdater.setFeedURL).toHaveBeenCalledWith({ url: STAGING });
    expect(t.autoUpdater.checkForUpdates).toHaveBeenCalled();
    expect(t.dirs.has(path.join(UPDATES, "old-release"))).toBe(false);

    expect(t.updater.applyUpdate()).toBe(false);
    t.listeners["update-downloaded"]?.();
    expect(t.updater.getState()).toBe("READY_TO_RESTART");
    expect(t.autoUpdater.quitAndInstall).not.toHaveBeenCalled();
    expect(t.updater.applyUpdate()).toBe(true);
    expect(t.autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  it("rejects a signature by an unpinned key without fetching the artifact", async () => {
    const t = setup({ signer: other.privateKey });
    expect(await t.updater.checkOnce()).toEqual({ status: "FAILED", code: "SIGNATURE_INVALID" });
    const u = setup({ deps: { pinnedKeys: { another: PEM } } });
    expect(await u.updater.checkOnce()).toEqual({ status: "FAILED", code: "SIGNATURE_KEY_NOT_PINNED" });
    for (const x of [t, u]) {
      expect(x.urls).not.toContain(ARTIFACT_URL);
      expect(x.autoUpdater.setFeedURL).not.toHaveBeenCalled();
    }
  });

  it("names the staged package with the Squirrel maker's NuGet version for prereleases", async () => {
    const t = setup({ manifest: buildManifest("1.1.0-beta.1+sha.5") });
    expect(await t.updater.checkOnce()).toEqual({ status: "STAGED", releaseId: RELEASE_ID, version: "1.1.0-beta.1+sha.5" });
    const name = `${SQUIRREL_PACKAGE_NAME}-1.1.0-beta1-full.nupkg`;
    expect(t.files.has(path.join(STAGING, name))).toBe(true);
    expect(t.files.get(path.join(STAGING, "RELEASES"))).toContain(` ${name} `);
  });

  it("does not fetch a signature from an untrusted host", async () => {
    const t = setup({ manifest: buildManifest("1.1.0", undefined, (m) => (m["detachedSignatureUrl"] = "https://evil.test/manifest.sig")) });
    expect(await t.updater.checkOnce()).toEqual({ status: "FAILED", code: "URL_HOST_UNTRUSTED" });
    expect(t.urls).toEqual([MANIFEST_URL]);
  });

  it("rejects an oversized signature without fetching the artifact", async () => {
    const t = setup({ signature: Buffer.alloc(MAX_SIGNATURE_BYTES + 1) });
    expect(await t.updater.checkOnce()).toEqual({ status: "FAILED", code: "SIGNATURE_TOO_LARGE" });
    expect(t.urls).toEqual([MANIFEST_URL, SIG_URL]);
  });

  it("rejects a manifest host that is not trusted", async () => {
    const t = setup({ manifest: buildManifest("1.1.0", undefined, (m) => ((m["artifacts"] as { role: string; downloadUrl: string }[])[0]!.downloadUrl = "https://evil.test/x")) });
    expect(await t.updater.checkOnce()).toMatchObject({ status: "FAILED", code: "URL_HOST_UNTRUSTED" });
    expect(t.urls).not.toContain(ARTIFACT_URL);
    expect(t.autoUpdater.setFeedURL).not.toHaveBeenCalled();
  });

  it("rejects tampered manifest bytes", async () => {
    const tampered = Buffer.from(JSON.stringify(buildManifest("9.9.9")));
    const t = setup({ manifestBytes: tampered, manifest: buildManifest("1.1.0") });
    expect(await t.updater.checkOnce()).toEqual({ status: "FAILED", code: "SIGNATURE_INVALID" });
    expect(t.urls).toEqual([MANIFEST_URL, SIG_URL]);
    expect(t.autoUpdater.setFeedURL).not.toHaveBeenCalled();
  });

  it("rejects a downgrade and reports same version as up to date, fetching no artifact", async () => {
    const down = setup({ manifest: buildManifest("0.9.0") });
    expect(await down.updater.checkOnce()).toEqual({ status: "FAILED", code: "DOWNGRADE_REJECTED" });
    const same = setup({ manifest: buildManifest("1.0.0") });
    expect(await same.updater.checkOnce()).toEqual({ status: "UP_TO_DATE" });
    for (const x of [down, same]) expect(x.urls).toEqual([MANIFEST_URL, SIG_URL]);
  });

  it("skips the update when the installed db schema is unknown", async () => {
    const t = setup({ deps: { installed: { desktopVersion: "1.0.0", bridgeVersion: 1 } } });
    expect(await t.updater.checkOnce()).toEqual({ status: "SKIPPED", code: "DB_SCHEMA_UNKNOWN" });
    expect(t.urls).toEqual([MANIFEST_URL, SIG_URL]);
  });

  it("removes the staged file on a hash mismatch and does not set the feed", async () => {
    const t = setup({ artifact: Buffer.from("different bytes") });
    expect(await t.updater.checkOnce()).toEqual({ status: "FAILED", code: "ARTIFACT_HASH_MISMATCH" });
    expect(t.files.has(FILE)).toBe(false);
    expect(t.files.has(path.join(STAGING, "RELEASES"))).toBe(false);
    expect(t.autoUpdater.setFeedURL).not.toHaveBeenCalled();
  });

  it("makes no fetch when config is missing or the build is unpackaged", async () => {
    const cases: Partial<UpdaterDeps>[] = [
      { pinnedKeys: {} },
      { trustedFeedHosts: [] },
      { manifestUrl: "http://updates.example.test/manifest.json" },
      { manifestUrl: "" },
      { isPackaged: false },
    ];
    for (const deps of cases) {
      const t = setup({ deps });
      expect(t.updater.enabled).toBe(false);
      expect(await t.updater.checkOnce()).toEqual({ status: "DISABLED" });
      expect(t.fetch).not.toHaveBeenCalled();
    }
  });

  it("downloads once for concurrent checks", async () => {
    const t = setup();
    const [a, b] = await Promise.all([t.updater.checkOnce(), t.updater.checkOnce()]);
    expect(a).toBe(b);
    expect(t.urls.filter((u) => u === ARTIFACT_URL)).toHaveLength(1);
  });

  it("rejects an oversized manifest without parsing it", async () => {
    const t = setup({ manifestBytes: Buffer.alloc(MAX_MANIFEST_BYTES + 1, 0x20) });
    expect(await t.updater.checkOnce()).toEqual({ status: "FAILED", code: "MANIFEST_TOO_LARGE" });
    expect(t.urls).toEqual([MANIFEST_URL]);
  });

  it("logs only a sanitized code on failure", async () => {
    const log = vi.fn();
    const t = setup({ signer: other.privateKey, deps: { log } });
    await t.updater.checkOnce();
    expect(log).toHaveBeenCalledWith("update check failed: SIGNATURE_INVALID");
  });
});
