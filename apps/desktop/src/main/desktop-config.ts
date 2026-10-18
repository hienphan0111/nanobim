import { readFile } from "node:fs/promises";
import path from "node:path";

export interface DesktopConfig {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  clientId: string;
  scopes: string[];
  apiBaseUrl: string;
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

/** Returns the config, or `undefined` when any field is missing or invalid. Never echoes values. */
export function parseDesktopConfig(raw: unknown, opts: { allowInsecureLoopback: boolean }): DesktopConfig | undefined {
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
  return { issuer, authorizationEndpoint, tokenEndpoint, clientId, scopes: [...scopes], apiBaseUrl };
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
    const config = parseDesktopConfig(JSON.parse(await read(file)), { allowInsecureLoopback: !opts.isPackaged });
    if (config) return config;
    opts.log?.("desktop auth config is invalid; sign-in is disabled");
  } catch {
    opts.log?.("desktop auth config is missing or unreadable; sign-in is disabled");
  }
  return undefined;
}
