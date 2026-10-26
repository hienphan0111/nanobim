import { readFile } from "node:fs/promises";
import path from "node:path";

export interface DesktopConfig {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  clientId: string;
  scopes: string[];
  apiBaseUrl: string;
  /** Update settings are all optional; the updater stays disabled unless the three feed fields are valid. */
  updateManifestUrl?: string;
  trustedFeedHosts?: string[];
  /** `keyId` -> public key PEM. */
  releaseKeys?: Record<string, string>;
  /** Agent DB schema the installed app is compatible with; absent means updates are skipped. */
  dbSchema?: number;
  /** Absolute local-drive path of the agent executable; absent means the packaged agent. */
  agentExecutablePath?: string;
}

export const CONFIG_ENV = "MACH_BIM_DESKTOP_CONFIG";
export const CONFIG_FILE = "desktop-config.json";

const URL_FIELDS = ["issuer", "authorizationEndpoint", "tokenEndpoint", "apiBaseUrl"] as const;

/** Only `https:`; `allowLoopback` additionally permits `http://127.0.0.1` (not `localhost`). */
function isAllowedUrl(value: string, field: (typeof URL_FIELDS)[number], allowLoopback: boolean): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  // Match buildBackendRequest: these components cannot be used in a backend base URL.
  if (field === "apiBaseUrl" && (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "")) return false;
  if (url.protocol === "https:") return true;
  return field === "apiBaseUrl" && allowLoopback && url.protocol === "http:" && url.hostname === "127.0.0.1";
}

const nonEmpty = (value: unknown): value is string => typeof value === "string" && value !== "";

/** Invalid or partial update fields are dropped so the updater fails closed without affecting sign-in. */
function parseUpdateFields(record: Record<string, unknown>): Pick<DesktopConfig, "updateManifestUrl" | "trustedFeedHosts" | "releaseKeys" | "dbSchema"> {
  const out: ReturnType<typeof parseUpdateFields> = {};
  const { updateManifestUrl, trustedFeedHosts, releaseKeys, dbSchema } = record;
  if (Number.isInteger(dbSchema) && (dbSchema as number) >= 0) out.dbSchema = dbSchema as number;
  if (!nonEmpty(updateManifestUrl)) return out;
  try {
    if (new URL(updateManifestUrl).protocol !== "https:") return out;
  } catch {
    return out;
  }
  if (!Array.isArray(trustedFeedHosts) || trustedFeedHosts.length === 0 || !trustedFeedHosts.every(nonEmpty)) return out;
  if (releaseKeys === null || typeof releaseKeys !== "object" || Array.isArray(releaseKeys)) return out;
  const keys = Object.entries(releaseKeys);
  if (keys.length === 0 || !keys.every(([id, pem]) => id !== "" && nonEmpty(pem))) return out;
  out.updateManifestUrl = updateManifestUrl;
  out.trustedFeedHosts = [...trustedFeedHosts];
  out.releaseKeys = Object.fromEntries(keys as [string, string][]);
  return out;
}

/** `X:\\...` only: no `/`, NUL, `..` segments, or device prefixes (`\\\\?\\`, `\\\\.\\` never match the drive form anyway). */
function isValidAgentExecutablePath(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 260) return false;
  if (!/^[A-Za-z]:\\/.test(value) || value.includes("/") || value.includes("\0")) return false;
  return !value.split("\\").includes("..");
}

/** Returns the configured agent path, or the packaged default under `resourcesPath`. */
export function resolveAgentExecutablePath(config: DesktopConfig | undefined, resourcesPath: string): string {
  return config?.agentExecutablePath ?? path.win32.join(resourcesPath, "agent", "NanoBIM.Agent.exe");
}

/** Returns the config, or `undefined` when any field is missing or invalid. Never echoes values. */
export function parseDesktopConfig(raw: unknown, opts: { allowInsecureLoopback: boolean; log?: (line: string) => void }): DesktopConfig | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const { clientId, scopes } = record;
  if (!nonEmpty(clientId)) return undefined;
  if (!Array.isArray(scopes) || scopes.length === 0 || !scopes.every(nonEmpty)) return undefined;
  const urls: Partial<Record<(typeof URL_FIELDS)[number], string>> = {};
  for (const field of URL_FIELDS) {
    const value = record[field];
    if (!nonEmpty(value) || !isAllowedUrl(value, field, opts.allowInsecureLoopback)) return undefined;
    urls[field] = value;
  }
  const { issuer, authorizationEndpoint, tokenEndpoint, apiBaseUrl } = urls;
  if (!issuer || !authorizationEndpoint || !tokenEndpoint || !apiBaseUrl) return undefined;
  const config: DesktopConfig = { issuer, authorizationEndpoint, tokenEndpoint, clientId, scopes: [...scopes], apiBaseUrl, ...parseUpdateFields(record) };
  const agentPath = record.agentExecutablePath;
  if (isValidAgentExecutablePath(agentPath)) config.agentExecutablePath = agentPath;
  else if (agentPath !== undefined) opts.log?.("agentExecutablePath is invalid; using the packaged agent");
  return config;
}

export interface LoadConfigOptions {
  env: Record<string, string | undefined>;
  userDataDir: string;
  isPackaged: boolean;
  readFile?: (file: string) => Promise<string>;
  /** Receives one redacted line when the config is missing or invalid. */
  log?: (line: string) => void;
}

/** Reads the dev config; any failure leaves the app signed out and logs a single fixed line. */
export async function loadDesktopConfig(opts: LoadConfigOptions): Promise<DesktopConfig | undefined> {
  const read = opts.readFile ?? ((file: string) => readFile(file, "utf8"));
  const file = opts.env[CONFIG_ENV] || path.join(opts.userDataDir, CONFIG_FILE);
  try {
    const config = parseDesktopConfig(JSON.parse(await read(file)), { allowInsecureLoopback: !opts.isPackaged, log: opts.log });
    if (config) return config;
    opts.log?.("desktop auth config is invalid; sign-in is disabled");
  } catch {
    opts.log?.("desktop auth config is missing or unreadable; sign-in is disabled");
  }
  return undefined;
}
