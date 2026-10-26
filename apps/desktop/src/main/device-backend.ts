import { randomUUID } from "node:crypto";
import { BRIDGE_LIMITS, systemClock } from "@mach-bim/bridge-core";
import type { DeadlineClock } from "@mach-bim/bridge-core";
import { validate } from "@mach-bim/contracts";
import { readCapped } from "./backend-forwarder.js";
import type { BackendFetch } from "./backend-forwarder.js";

export type DeviceConflictCode = "DEVICE_ID_CONFLICT" | "DEVICE_REVOKED" | "DEVICE_EXPIRED";

export interface DeviceCredentialResult {
  token: string;
  metadata: unknown;
  device: unknown;
}

export type DeviceCallOutcome =
  | { kind: "ok"; credential: DeviceCredentialResult }
  | { kind: "conflict"; code: DeviceConflictCode }
  | { kind: "unauthorized" }
  | { kind: "transient" }
  | { kind: "other"; status: number; code?: string };

export interface DeviceBackendOptions {
  baseUrl: string;
  fetch: BackendFetch;
  /** Dev only: permits an `http://127.0.0.1` base URL. */
  allowInsecureLoopback?: boolean;
  clock?: DeadlineClock;
  /** Fresh Idempotency-Key per call. */
  newKey?: () => string;
  deadlineMs?: number;
}

export interface DeviceBackend {
  enroll(input: { accessToken: string; body: unknown }): Promise<DeviceCallOutcome>;
  rotate(input: { deviceId: string; deviceCredential: string }): Promise<DeviceCallOutcome>;
}

const DEFAULT_DEADLINE_MS = 30_000;
const CONFLICT_CODES: readonly string[] = ["DEVICE_ID_CONFLICT", "DEVICE_REVOKED", "DEVICE_EXPIRED"];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const invalidResponse = (status: number): DeviceCallOutcome => ({ kind: "other", status, code: "INVALID_RESPONSE" });

function resolveBase(opts: DeviceBackendOptions): string {
  const base = new URL(opts.baseUrl);
  const loopback = opts.allowInsecureLoopback === true && base.protocol === "http:" && base.hostname === "127.0.0.1";
  if (base.protocol !== "https:" && !loopback) throw new Error("baseUrl must be https");
  if (base.username !== "" || base.password !== "" || base.search !== "" || base.hash !== "") {
    throw new Error("baseUrl must not carry credentials, query or fragment");
  }
  const path = base.pathname.replace(/\/+$/, "");
  return `${base.origin}${path.endsWith("/v2") ? path : `${path}/v2`}`;
}

function mapResponse(status: number, bytes: Uint8Array): DeviceCallOutcome {
  if (status === 401) return { kind: "unauthorized" };
  if (status >= 300 && status < 400) return invalidResponse(status);
  if (status === 429 || status >= 500) return { kind: "transient" };
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return invalidResponse(status);
  }
  if (status === 200 || status === 201) {
    if (!validate("device-credential", body).ok) return invalidResponse(status);
    const parsed = body as { device: unknown; credentialMetadata: unknown; credential: { token: string } };
    return {
      kind: "ok",
      credential: { token: parsed.credential.token, metadata: parsed.credentialMetadata, device: parsed.device },
    };
  }
  let code: string | undefined;
  if (validate("error", body).ok) code = (body as { code: string }).code;
  if (status === 409 && code !== undefined && CONFLICT_CODES.includes(code)) {
    return { kind: "conflict", code: code as DeviceConflictCode };
  }
  return { kind: "other", status, ...(code !== undefined ? { code } : {}) };
}

/** Dedicated main-process client for device enrollment and device-bearer rotation. */
export function createDeviceBackend(opts: DeviceBackendOptions): DeviceBackend {
  const clock = opts.clock ?? systemClock;
  const newKey = opts.newKey ?? randomUUID;
  const deadlineMs = Math.min(opts.deadlineMs ?? DEFAULT_DEADLINE_MS, BRIDGE_LIMITS.maxTimeoutMs);

  async function post(path: string, bearer: string, body: string | undefined): Promise<DeviceCallOutcome> {
    const url = `${resolveBase(opts)}${path}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${bearer}`,
      "Idempotency-Key": newKey(),
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const controller = new AbortController();
    let onAbort: () => void = () => undefined;
    const aborted = new Promise<"aborted">((resolve) => {
      onAbort = () => resolve("aborted");
    });
    const handle = clock.setTimeout(() => {
      controller.abort();
      onAbort();
    }, deadlineMs);
    const work = (async (): Promise<DeviceCallOutcome> => {
      try {
        const response = await opts.fetch(url, {
          method: "POST",
          headers,
          body,
          redirect: "error",
          signal: controller.signal,
        });
        const read = await readCapped(response);
        if (read.kind === "too-large") return invalidResponse(response.status);
        return mapResponse(response.status, read.bytes);
      } catch {
        // Error text can embed the URL or headers; never surface it.
        return { kind: "transient" };
      }
    })();
    try {
      const winner = await Promise.race([work, aborted]);
      return winner === "aborted" ? { kind: "transient" } : winner;
    } finally {
      clock.clearTimeout(handle);
    }
  }

  return {
    enroll({ accessToken, body }) {
      if (accessToken === "" || !validate("device-enroll-request", body).ok) {
        return Promise.reject(new Error("Invalid device enrollment request"));
      }
      return post("/devices", accessToken, JSON.stringify(body));
    },
    rotate({ deviceId, deviceCredential }) {
      if (deviceCredential === "" || !UUID_RE.test(deviceId)) {
        return Promise.reject(new Error("Invalid device rotation request"));
      }
      return post(`/devices/${encodeURIComponent(deviceId)}/credential-rotations`, deviceCredential, undefined);
    },
  };
}
