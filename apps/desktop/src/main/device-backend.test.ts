import { describe, expect, it, vi } from "vitest";
import type { DeadlineClock } from "@mach-bim/bridge-core";
import { createDeviceBackend } from "./device-backend.js";
import type { BackendFetch } from "./backend-forwarder.js";

const USER = "sentinel-user-token";
const DEVICE_CRED = "sentinel-device-credential";
const RESP_TOKEN = "sentinel-response-token";
const ID = "11111111-1111-4111-8111-111111111111";

const enrollBody = () => ({
  deviceId: ID,
  hostname: "host",
  osBuild: "10.0.26100",
  agentBuildHash: "a".repeat(64),
  adapterLanes: ["revit-2025"],
});

const device = () => ({
  deviceId: ID,
  hostname: "host",
  osBuild: "10.0.26100",
  agentBuildHash: "a".repeat(64),
  userId: "22222222-2222-4222-8222-222222222222",
  tenantId: "33333333-3333-4333-8333-333333333333",
  status: "ACTIVE",
  lastSeen: "2026-10-26T00:00:00Z",
});
const credBody = () => ({
  device: device(),
  credentialMetadata: {
    audience: "mach-agent",
    scope: `device:${ID}`,
    capabilities: ["model.read"],
    expiresAt: "2026-10-27T00:00:00Z",
  },
  credential: { token: RESP_TOKEN },
});
const err = (code: string) => ({
  code,
  message: "m",
  correlationId: "00000000-0000-4000-8000-000000000010",
  retryable: false,
});
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const make = (fetch: BackendFetch, clock?: DeadlineClock) => {
  let n = 0;
  return createDeviceBackend({
    baseUrl: "https://api.example",
    fetch,
    newKey: () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`,
    ...(clock ? { clock } : {}),
  });
};

describe("createDeviceBackend", () => {
  it("enroll sends the user bearer and a fresh idempotency key per call", async () => {
    const fetch = vi.fn<BackendFetch>(async () => json(credBody(), 201));
    const b = make(fetch);
    const out = await b.enroll({ accessToken: USER, body: enrollBody() });
    await b.enroll({ accessToken: USER, body: enrollBody() });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://api.example/v2/devices");
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    expect(init.headers["Authorization"]).toBe(`Bearer ${USER}`);
    expect(init.headers["Idempotency-Key"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(fetch.mock.calls[1]![1].headers["Idempotency-Key"]).not.toBe(init.headers["Idempotency-Key"]);
    expect(out).toMatchObject({ kind: "ok", credential: { token: RESP_TOKEN } });
  });

  it("uses a real uuid key by default", async () => {
    const fetch = vi.fn<BackendFetch>(async () => json(credBody()));
    await createDeviceBackend({ baseUrl: "https://api.example", fetch }).enroll({ accessToken: USER, body: enrollBody() });
    expect(fetch.mock.calls[0]![1].headers["Idempotency-Key"]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4/);
  });

  it("rotate sends only the device credential", async () => {
    const fetch = vi.fn<BackendFetch>(async () => json(credBody()));
    const b = make(fetch);
    await b.rotate({ deviceId: ID, deviceCredential: DEVICE_CRED });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(`https://api.example/v2/devices/${ID}/credential-rotations`);
    expect(init.headers["Authorization"]).toBe(`Bearer ${DEVICE_CRED}`);
    expect(JSON.stringify(init)).not.toContain(USER);
    expect(init.headers["Idempotency-Key"]).toBeTruthy();
  });

  it("rejects an invalid enroll body before fetch", async () => {
    const fetch = vi.fn<BackendFetch>();
    await expect(
      make(fetch).enroll({ accessToken: USER, body: { ...enrollBody(), hostname: "h".repeat(256) } }),
    ).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects a non-uuid deviceId before fetch", async () => {
    const fetch = vi.fn<BackendFetch>();
    await expect(make(fetch).rotate({ deviceId: "../x", deviceCredential: DEVICE_CRED })).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  const table: [string, () => Response | Promise<Response>, unknown][] = [
    ["200 valid", () => json(credBody()), { kind: "ok" }],
    ["200 credential missing", () => json({ ...credBody(), credential: undefined }), { kind: "other", status: 200, code: "INVALID_RESPONSE" }],
    ["200 non-json", () => new Response("nope", { status: 200 }), { kind: "other", code: "INVALID_RESPONSE" }],
    ["409 id conflict", () => json(err("DEVICE_ID_CONFLICT"), 409), { kind: "conflict", code: "DEVICE_ID_CONFLICT" }],
    ["409 revoked", () => json(err("DEVICE_REVOKED"), 409), { kind: "conflict", code: "DEVICE_REVOKED" }],
    ["409 expired", () => json(err("DEVICE_EXPIRED"), 409), { kind: "conflict", code: "DEVICE_EXPIRED" }],
    ["409 FOO", () => json(err("FOO"), 409), { kind: "other", status: 409, code: "FOO" }],
    ["401", () => json(err("UNAUTHENTICATED"), 401), { kind: "unauthorized" }],
    ["500", () => json(err("INTERNAL"), 500), { kind: "transient" }],
    ["503", () => json(err("X"), 503), { kind: "transient" }],
    ["429", () => json(err("X"), 429), { kind: "transient" }],
    ["403", () => json(err("FORBIDDEN"), 403), { kind: "other", status: 403, code: "FORBIDDEN" }],
    ["302", () => new Response(null, { status: 302 }), { kind: "other", code: "INVALID_RESPONSE" }],
    ["oversize", () => new Response("x", { status: 200, headers: { "content-length": "99999999" } }), { kind: "other", code: "INVALID_RESPONSE" }],
    ["fetch rejection", () => Promise.reject(new Error(`boom ${USER} ${DEVICE_CRED}`)), { kind: "transient" }],
  ];

  it.each(table)("maps %s", async (_n, respond, expected) => {
    const b = make(async () => respond());
    const outs = [
      await b.enroll({ accessToken: USER, body: enrollBody() }),
      await b.rotate({ deviceId: ID, deviceCredential: DEVICE_CRED }),
    ];
    for (const out of outs) {
      expect(out).toMatchObject(expected as object);
      if (out.kind !== "ok") {
        const text = JSON.stringify(out);
        for (const s of [USER, DEVICE_CRED, RESP_TOKEN]) expect(text).not.toContain(s);
      }
    }
  });

  it("maps a deadline to transient", async () => {
    let fire: () => void = () => undefined;
    const clock: DeadlineClock = { setTimeout: (fn) => ((fire = fn), 1), clearTimeout: () => undefined };
    const b = make(() => new Promise<Response>(() => undefined), clock);
    const pending = b.rotate({ deviceId: ID, deviceCredential: DEVICE_CRED });
    await Promise.resolve();
    fire();
    expect(await pending).toEqual({ kind: "transient" });
  });

  it("rejects an insecure base URL without leaking tokens", async () => {
    const fetch = vi.fn<BackendFetch>();
    const b = createDeviceBackend({ baseUrl: "http://evil.example", fetch });
    const e = await b.enroll({ accessToken: USER, body: enrollBody() }).catch((x: unknown) => x);
    expect(String(e)).not.toContain(USER);
    expect(fetch).not.toHaveBeenCalled();
  });
});
