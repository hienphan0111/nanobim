import { createHash } from "node:crypto";
import path from "node:path";
import { checkUpgrade, verifyArtifact, verifyManifest } from "@mach-bim/release-verify";
import type { ReleaseManifest } from "@mach-bim/release-verify";
import { SQUIRREL_PACKAGE_NAME, squirrelVersion } from "./squirrel-package.js";

export const MAX_MANIFEST_BYTES = 1024 * 1024;
export const MAX_SIGNATURE_BYTES = 4 * 1024;

export interface UpdaterResponse {
  ok: boolean;
  status: number;
  body: AsyncIterable<Uint8Array> | null;
}

export interface UpdaterFs {
  mkdir(dir: string, opts: { recursive: true }): Promise<unknown>;
  readdir(dir: string): Promise<string[]>;
  rm(target: string, opts: { recursive: true; force: true }): Promise<void>;
  /** Streams `data` to `file` without buffering it whole. */
  writeFile(file: string, data: string | AsyncIterable<Uint8Array>): Promise<void>;
  createReadStream(file: string): AsyncIterable<Uint8Array>;
}

export interface AutoUpdaterLike {
  setFeedURL(options: { url: string }): void;
  checkForUpdates(): void;
  on(event: "update-downloaded", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  quitAndInstall(): void;
}

export interface UpdaterDeps {
  fetch(url: string): Promise<UpdaterResponse>;
  fs: UpdaterFs;
  autoUpdater: AutoUpdaterLike;
  now(): number;
  /** Absolute `<userData>/updates`. */
  updatesDir: string;
  isPackaged: boolean;
  installed: { desktopVersion: string; bridgeVersion: number; dbSchema?: number | undefined };
  /** `keyId` -> public key PEM. */
  pinnedKeys: Record<string, string>;
  trustedFeedHosts: string[];
  manifestUrl: string;
  log?: (line: string) => void;
}

export type UpdateState = "IDLE" | "CHECKING" | "READY_TO_RESTART";

export type UpdateCheckResult =
  | { status: "DISABLED" }
  | { status: "UP_TO_DATE" }
  | { status: "STAGED"; releaseId: string; version: string }
  | { status: "SKIPPED"; code: "DB_SCHEMA_UNKNOWN" }
  | { status: "FAILED"; code: string };

export interface Updater {
  readonly enabled: boolean;
  checkOnce(): Promise<UpdateCheckResult>;
  applyUpdate(): boolean;
  getState(): UpdateState;
  getLastCheckAt(): number | undefined;
}

class Failure extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

function isHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.username === "" && url.password === "";
  } catch {
    return false;
  }
}

async function readBounded(response: UpdaterResponse, limit: number, tooLarge: string): Promise<Uint8Array> {
  if (!response.ok || !response.body) throw new Failure("FETCH_FAILED");
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.byteLength;
    if (total > limit) throw new Failure(tooLarge);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function createUpdater(deps: UpdaterDeps): Updater {
  const log = deps.log ?? (() => undefined);
  const hasConfig =
    isHttpsUrl(deps.manifestUrl) && Object.keys(deps.pinnedKeys).length > 0 && deps.trustedFeedHosts.length > 0;
  const enabled = deps.isPackaged && hasConfig;
  let state: UpdateState = "IDLE";
  let lastCheckAt: number | undefined;
  let inflight: Promise<UpdateCheckResult> | undefined;

  if (!hasConfig) log("updater disabled: update configuration is missing or invalid");

  async function get(url: string, limit: number, tooLarge: string): Promise<Uint8Array> {
    let response: UpdaterResponse;
    try {
      response = await deps.fetch(url);
    } catch {
      throw new Failure("FETCH_FAILED");
    }
    return readBounded(response, limit, tooLarge);
  }

  async function stage(manifest: ReleaseManifest): Promise<UpdateCheckResult> {
    const desktop = manifest.artifacts.find((a) => a.role === "DESKTOP");
    if (!desktop || !/^[0-9A-Za-z-]+$/.test(manifest.releaseId)) throw new Failure("MANIFEST_MALFORMED");
    const stagingDir = path.join(deps.updatesDir, manifest.releaseId);
    const fileName = `${SQUIRREL_PACKAGE_NAME}-${squirrelVersion(desktop.version)}-full.nupkg`;
    if (/[\\/]/.test(fileName)) throw new Failure("MANIFEST_MALFORMED");
    const file = path.join(stagingDir, fileName);

    await deps.fs.mkdir(deps.updatesDir, { recursive: true });
    for (const entry of await deps.fs.readdir(deps.updatesDir)) {
      if (entry !== manifest.releaseId) await deps.fs.rm(path.join(deps.updatesDir, entry), { recursive: true, force: true });
    }
    await deps.fs.mkdir(stagingDir, { recursive: true });

    let response: UpdaterResponse;
    try {
      response = await deps.fetch(desktop.downloadUrl);
    } catch {
      throw new Failure("FETCH_FAILED");
    }
    const body = response.body;
    if (!response.ok || !body) throw new Failure("FETCH_FAILED");

    const sha1 = createHash("sha1");
    let size = 0;
    async function* tee(): AsyncGenerator<Uint8Array> {
      for await (const chunk of body!) {
        sha1.update(chunk);
        size += chunk.byteLength;
        yield chunk;
      }
    }
    try {
      try {
        await deps.fs.writeFile(file, tee());
      } catch {
        throw new Failure("STAGE_FAILED");
      }
      const verified = await verifyArtifact(manifest, "DESKTOP", null, deps.fs.createReadStream(file));
      if (!verified.ok) throw new Failure(verified.code);
      await deps.fs.writeFile(
        path.join(stagingDir, "RELEASES"),
        `${sha1.digest("hex").toUpperCase()} ${fileName} ${size}\n`,
      );
    } catch (error) {
      await deps.fs.rm(file, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }

    deps.autoUpdater.setFeedURL({ url: stagingDir });
    deps.autoUpdater.checkForUpdates();
    return { status: "STAGED", releaseId: manifest.releaseId, version: desktop.version };
  }

  async function run(): Promise<UpdateCheckResult> {
    const manifestBytes = await get(deps.manifestUrl, MAX_MANIFEST_BYTES, "MANIFEST_TOO_LARGE");
    // The signature URL is read from the manifest only to locate it; trust comes from verifyManifest below.
    let signatureUrl: unknown;
    try {
      signatureUrl = (JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes)) as { detachedSignatureUrl?: unknown })
        .detachedSignatureUrl;
    } catch {
      throw new Failure("MANIFEST_MALFORMED");
    }
    if (typeof signatureUrl !== "string" || !isHttpsUrl(signatureUrl)) throw new Failure("MANIFEST_MALFORMED");
    let host: string;
    try {
      host = new URL(signatureUrl).hostname.toLowerCase();
    } catch {
      throw new Failure("MANIFEST_MALFORMED");
    }
    if (!deps.trustedFeedHosts.some((h) => h.toLowerCase() === host)) throw new Failure("URL_HOST_UNTRUSTED");
    const signature = await get(signatureUrl, MAX_SIGNATURE_BYTES, "SIGNATURE_TOO_LARGE");

    const verified = verifyManifest({
      manifestBytes,
      signature,
      pinnedKeys: deps.pinnedKeys,
      trustedFeedHosts: deps.trustedFeedHosts,
    });
    if (!verified.ok) throw new Failure(verified.code);

    const { dbSchema } = deps.installed;
    if (dbSchema === undefined) return { status: "SKIPPED", code: "DB_SCHEMA_UNKNOWN" };
    const upgrade = checkUpgrade({
      installed: { desktopVersion: deps.installed.desktopVersion, bridgeVersion: deps.installed.bridgeVersion, dbSchema },
      manifest: verified.manifest,
    });
    if (!upgrade.ok) throw new Failure(upgrade.code);
    if (upgrade.upToDate) return { status: "UP_TO_DATE" };
    return stage(verified.manifest);
  }

  function checkOnce(): Promise<UpdateCheckResult> {
    if (!enabled) return Promise.resolve({ status: "DISABLED" });
    if (inflight) return inflight;
    if (state === "READY_TO_RESTART") return Promise.resolve({ status: "UP_TO_DATE" });
    state = "CHECKING";
    lastCheckAt = deps.now();
    inflight = run()
      .catch((error: unknown): UpdateCheckResult => {
        const code = error instanceof Failure ? error.code : "UPDATE_CHECK_FAILED";
        log(`update check failed: ${code}`);
        return { status: "FAILED", code };
      })
      .finally(() => {
        inflight = undefined;
        if (state === "CHECKING") state = "IDLE";
      });
    return inflight;
  }

  if (enabled) {
    deps.autoUpdater.on("update-downloaded", () => {
      state = "READY_TO_RESTART";
    });
    deps.autoUpdater.on("error", () => log("updater error"));
  }

  return {
    enabled,
    checkOnce,
    applyUpdate() {
      if (state !== "READY_TO_RESTART") return false;
      deps.autoUpdater.quitAndInstall();
      return true;
    },
    getState: () => state,
    getLastCheckAt: () => lastCheckAt,
  };
}
