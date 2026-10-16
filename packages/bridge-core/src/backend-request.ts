import { BRIDGE_REGISTRY } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import type { BridgeCommand } from "./envelope.js";

export interface BackendRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | undefined;
}

export interface BackendRequestOptions {
  baseUrl: string;
  accessToken: string;
  idempotencyKey?: string;
  /** Permits `http://127.0.0.1` base URLs (dev/test only). */
  allowInsecureLoopback?: boolean;
}

export type BackendRequestErrorCode = "METHOD_NOT_ALLOWED" | "INVALID_PAYLOAD" | "INVALID_BASE_URL";

export class BackendRequestError extends Error {
  constructor(
    readonly code: BackendRequestErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "BackendRequestError";
  }
}

const API_PREFIX = "/v2";
const FORWARDED_HEADERS = new Map([
  ["idempotency-key", "Idempotency-Key"],
  ["if-match", "If-Match"],
]);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const invalid = (message: string) => new BackendRequestError("INVALID_PAYLOAD", message);

function parseBase(opts: BackendRequestOptions): URL {
  let base: URL;
  try {
    base = new URL(opts.baseUrl);
  } catch {
    throw new BackendRequestError("INVALID_BASE_URL", "baseUrl is not a valid URL");
  }
  const loopback = opts.allowInsecureLoopback === true && base.protocol === "http:" && base.hostname === "127.0.0.1";
  if (base.protocol !== "https:" && !loopback) {
    throw new BackendRequestError("INVALID_BASE_URL", "baseUrl must be https");
  }
  if (base.username !== "" || base.password !== "" || base.search !== "" || base.hash !== "") {
    throw new BackendRequestError("INVALID_BASE_URL", "baseUrl must not carry credentials, query or fragment");
  }
  return base;
}

function substitutePath(template: string, rawParams: unknown): string {
  const params = rawParams === undefined ? {} : rawParams;
  if (!isRecord(params)) throw invalid("payload.path must be an object");
  const used = new Set<string>();
  const out = template.replace(/\{([^}]+)\}/g, (_m, name: string) => {
    const value = Object.hasOwn(params, name) ? params[name] : undefined;
    if (typeof value !== "string" || value === "" || value === "." || value.includes("/") || value.includes("\\") || value.includes("..")) {
      throw invalid(`invalid path parameter ${name}`);
    }
    used.add(name);
    return encodeURIComponent(value);
  });
  for (const key of Object.keys(params)) {
    if (!used.has(key)) throw invalid(`unexpected path parameter ${key}`);
  }
  return out;
}

function buildQuery(rawQuery: unknown): string {
  if (rawQuery === undefined) return "";
  if (!isRecord(rawQuery)) throw invalid("payload.query must be an object");
  const parts: string[] = [];
  const add = (key: string, value: unknown) => {
    if (value === undefined) return;
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
      throw invalid(`invalid query value for ${key}`);
    }
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  };
  for (const [key, value] of Object.entries(rawQuery)) {
    if (Array.isArray(value)) value.forEach((v) => add(key, v));
    else add(key, value);
  }
  return parts.length === 0 ? "" : `?${parts.join("&")}`;
}

function buildHeaders(rawHeaders: unknown, opts: BackendRequestOptions, mutation: boolean): Record<string, string> {
  if (rawHeaders !== undefined && !isRecord(rawHeaders)) throw invalid("payload.header must be an object");
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(rawHeaders ?? {})) {
    const canonical = FORWARDED_HEADERS.get(name.toLowerCase());
    if (canonical === undefined || typeof value !== "string") continue;
    if (/[\r\n]/.test(value)) throw invalid(`invalid header value for ${name}`);
    headers[canonical] = value;
  }
  // Main owns the idempotency key: a renderer-supplied value never survives.
  delete headers["Idempotency-Key"];
  if (mutation && opts.idempotencyKey !== undefined) headers["Idempotency-Key"] = opts.idempotencyKey;
  headers["Authorization"] = `Bearer ${opts.accessToken}`;
  return headers;
}

/** Builds the backend HTTP request for a `shared.*` bridge command from the generated registry route. */
export function buildBackendRequest(command: BridgeCommand, opts: BackendRequestOptions): BackendRequest {
  const entry = Object.hasOwn(BRIDGE_REGISTRY, command.method) ? BRIDGE_REGISTRY[command.method] : undefined;
  if (entry === undefined || entry.target !== "shared" || entry.route === null) {
    throw new BackendRequestError("METHOD_NOT_ALLOWED", `${String(command.method)} has no backend route`);
  }
  const base = parseBase(opts);

  const space = entry.route.indexOf(" ");
  const method = entry.route.slice(0, space);
  const pathTemplate = entry.route.slice(space + 1);

  const payload = command.payload;
  const path = substitutePath(pathTemplate, payload["path"]);
  const query = buildQuery(payload["query"]);
  const basePath = base.pathname.replace(/\/+$/, "");
  const prefix = basePath.endsWith(API_PREFIX) ? basePath : `${basePath}${API_PREFIX}`;

  const url = new URL(`${prefix}${path}${query}`, base.origin);
  if (url.origin !== base.origin) throw invalid("resolved URL origin differs from baseUrl");

  const body = payload["body"];
  const serializedBody = body === undefined ? undefined : JSON.stringify(body);
  const headers = buildHeaders(payload["header"], opts, entry.mutation);
  if (serializedBody !== undefined) headers["Content-Type"] = "application/json";
  return {
    method,
    url: url.toString(),
    headers,
    body: serializedBody,
  };
}
