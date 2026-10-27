import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Duplex, PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FrameDecoder, encodeFrame } from "@mach-bim/agent-channel";
import { BRIDGE_VERSION, FileIntentStore } from "@mach-bim/bridge-core";
import type { FrameContext } from "@mach-bim/bridge-core";
import { AuthSession, DEVICE_CREDENTIAL_KEY, DEVICE_ID_KEY, InMemoryCredentialVault, LoopbackCallbackError } from "@mach-bim/desktop-auth";
import type { LoopbackCallback } from "@mach-bim/desktop-auth";
import { createAgentLink } from "./agent-link.js";
import { createAuthController } from "./auth.js";
import type { AbortableTokenFetch } from "./auth.js";
import type { BackendFetch } from "./backend-forwarder.js";
import type { DesktopConfig } from "./desktop-config.js";
import { createDeviceAgentSync } from "./device-agent-sync.js";
import { createDeviceBackend } from "./device-backend.js";
import { createDeviceEnrollment } from "./device-enrollment.js";
import { createAppDispatcher } from "./dispatcher.js";

const H = 3_600_000;
const NOW = 1_800_000_000_000;
const SESSION = "00000000-0000-4000-8000-000000000101";
const SUB = "00000000-0000-4000-8000-0000000000bb";
const AGENT_HASH = "a".repeat(64);
const CONFIG: DesktopConfig = {
  issuer: "https://idp.example",
  authorizationEndpoint: "https://idp.example/authorize",
  tokenEndpoint: "https://idp.example/token",
  clientId: "desktop",
  scopes: ["openid"],
  apiBaseUrl: "https://api.example",
};
const ctx: FrameContext = {
  expectedSessionId: SESSION,
  sender: { webContentsId: 3, frameId: 1, isMainFrame: true, origin: "app://mach-bim" },
  boundWebContentsId: 3,
  boundFrameId: 1,
};
const SET_METHOD = "agent.setDeviceCredential";
const ALL_CAPABILITIES = ["agent.ping", SET_METHOD, "agent.clearDeviceCredential"];
const USER_SENTINEL = "SENTINEL-USER-00000000-0000-4000-8000-000000000001";

const exampleUrl = (name: string) => new URL(`../../../../docs/prd/contracts/examples/${name}`, import.meta.url);
const example = (name: string) => JSON.parse(readFileSync(exampleUrl(name), "utf8")) as Record<string, unknown>;

/** One fake clock for the link, sync, backend and auth; nothing here waits on real time. */
class FakeClock {
  get current(): number { return Date.now(); }
  now = () => this.current;
  setTimeout = (fn: () => void, ms: number): unknown => setTimeout(fn, ms);
  clearTimeout = (handle: unknown): void => clearTimeout(handle as ReturnType<typeof setTimeout>);
  async advance(ms: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(ms);
    await settle();
  }
}

const settle = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(0);
};

interface Recorded {
  url: string;
  method: string;
  headers: Headers;
  body: string;
}
type DeviceReply = () => Response;

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status });
const credentialBody = (deviceId: string, token: string, expiresAt: string): unknown => {
  const base = example("device-credential.json") as { device: Record<string, unknown>; credentialMetadata: Record<string, unknown> };
  return {
    device: { ...base.device, deviceId },
    credentialMetadata: { ...base.credentialMetadata, scope: `device:${deviceId}`, expiresAt },
    credential: { token },
  };
};

function build() {
  const clock = new FakeClock();
  const dir = mkdtempSync(path.join(tmpdir(), "device-sentinel-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const intentFile = path.join(dir, "intents.json");

  // Captured surfaces.
  const logs: string[] = [];
  const frames: string[] = [];
  const errors: string[] = [];
  const log = (line: string): void => void logs.push(line);

  // Fake backend.
  const requests: Recorded[] = [];
  const issued: string[] = [];
  const replies: { enroll: DeviceReply[]; rotate: DeviceReply[] } = { enroll: [], rotate: [] };
  const issue = (kind: "ENROLL" | "ROTATE"): string => {
    const token = `SENTINEL-${kind}-00000000-0000-4000-8000-${String(issued.length + 1).padStart(12, "0")}`;
    issued.push(token);
    return token;
  };
  const okCredential = (kind: "ENROLL" | "ROTATE", deviceId: string): Response =>
    json(kind === "ENROLL" ? 201 : 200, credentialBody(deviceId, issue(kind), new Date(clock.current + 30 * 24 * H).toISOString()));
  const backendFetch: BackendFetch = async (url, init) => {
    const headers = new Headers(init.headers);
    const body = typeof init.body === "string" ? init.body : "";
    requests.push({ url, method: init.method ?? "GET", headers, body });
    const { pathname } = new URL(url);
    if (init.method === "POST" && pathname.endsWith("/v2/devices")) {
      const deviceId = (JSON.parse(body) as { deviceId: string }).deviceId;
      return (replies.enroll.shift() ?? (() => okCredential("ENROLL", deviceId)))();
    }
    const rotation = /\/v2\/devices\/([^/]+)\/credential-rotations$/.exec(pathname);
    if (rotation) return (replies.rotate.shift() ?? (() => okCredential("ROTATE", rotation[1]!)))();
    const revocation = /\/v2\/devices\/([^/]+)\/revocations$/.exec(pathname);
    if (revocation) return json(200, { ...(example("device.json")), deviceId: revocation[1], status: "REVOKED" });
    if (pathname.endsWith("/v2/devices")) return json(200, example("device-list.json"));
    return json(404, { code: "NOT_FOUND", message: "m", correlationId: "00000000-0000-4000-8000-000000000001", retryable: false });
  };

  // Fake agent on the other side of the pipe.
  const toAgent = new PassThrough();
  const fromAgent = new PassThrough();
  const stream = Duplex.from({ readable: fromAgent, writable: toAgent });
  const decoder = new FrameDecoder();
  const pipe: { method: string; raw: string }[] = [];
  const agent = { setReply: "ok" as "ok" | "error" };
  toAgent.on("data", (chunk: Buffer) => {
    for (const msg of decoder.push(chunk) as { method: string; requestId: number; payload: Record<string, unknown> }[]) {
      pipe.push({ method: msg.method, raw: JSON.stringify(msg) });
      let reply: unknown;
      if (msg.method === "channel.hello") {
        reply = {
          requestId: msg.requestId,
          ok: true,
          result: {
            bridgeVersion: 1,
            nonce: msg.payload["nonce"],
            agentBuildHash: AGENT_HASH,
            capabilities: ALL_CAPABILITIES,
            acceptedAt: "2026-10-26T00:00:00Z",
          },
        };
      } else if (msg.method === SET_METHOD && agent.setReply === "error") {
        reply = {
          requestId: msg.requestId,
          ok: false,
          error: { code: "INTERNAL", message: `rejected ${msg.payload["token"]}`, correlationId: "22222222-2222-4222-8222-222222222222", retryable: false },
        };
      } else {
        reply = { requestId: msg.requestId, ok: true, result: {} };
      }
      fromAgent.write(encodeFrame(reply));
    }
  });

  // Main graph, wired as in index.ts.
  const vault = new InMemoryCredentialVault();
  const vaultWrites = vi.spyOn(vault, "set");
  const session = new AuthSession({ vault, now: clock.now });
  const newLoopback = (): LoopbackCallback & { finish(): void } => {
    let resolve!: (v: { code: string }) => void;
    let reject!: (e: Error) => void;
    const result = new Promise<{ code: string }>((res, rej) => ((resolve = res), (reject = rej)));
    result.catch(() => undefined);
    return { redirectUri: "http://127.0.0.1:5555/callback", result, cancel: () => reject(new LoopbackCallbackError("AUTH_CANCELLED")), finish: () => resolve({ code: "code" }) };
  };
  let loopback = newLoopback();
  let nonce = "";
  const tokenFetch: AbortableTokenFetch = async () => {
    const claims = { iss: CONFIG.issuer, aud: CONFIG.clientId, nonce, sub: SUB, iat: clock.current / 1000, exp: clock.current / 1000 + 600 };
    const id_token = `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({ access_token: USER_SENTINEL, refresh_token: "SENTINEL-REFRESH-00000000-0000-4000-8000-000000000001", id_token, token_type: "Bearer", expires_in: 90 * 24 * 3600 }),
    };
  };
  const sync: { v?: ReturnType<typeof createDeviceAgentSync> } = {};
  const enrollment = createDeviceEnrollment({
    vault,
    backend: createDeviceBackend({ baseUrl: CONFIG.apiBaseUrl, fetch: backendFetch, clock }),
    getAccessToken: () => session.getAccessToken(),
    clock,
    os: { hostname: () => "synthetic-host", release: () => "synthetic-os" },
    agentBuildHash: () => AGENT_HASH,
    handOff: {
      set: (cred) => sync.v?.handOff.set(cred),
      clear: async () => (await sync.v?.handOff.clear()) ?? "OK",
    },
    log,
  });
  sync.v = createDeviceAgentSync({ enrollment, isSignedIn: () => session.state() === "SIGNED_IN", clock, log });
  const signInSession = session.signIn.bind(session);
  session.signIn = async (...args) => {
    await signInSession(...args);
    sync.v?.signedIn();
  };
  const controller = createAuthController({
    disposers: [() => sync.v?.signedOut()],
    config: CONFIG,
    session,
    openBrowser: async (url) => {
      nonce = new URL(url).searchParams.get("nonce") ?? "";
    },
    fetch: tokenFetch,
    now: clock.now,
    startLoopback: async () => (loopback = newLoopback()),
    log,
  });
  let agentState: "OFFLINE" | "READY" = "OFFLINE";
  const dispatcher = createAppDispatcher(undefined, {
    auth: { controller, session },
    backend: { baseUrl: CONFIG.apiBaseUrl, fetch: backendFetch },
    device: { vault, onThisDeviceRevoked: async () => (await sync.v?.revokedLocally()) ?? "OK" },
    createIntentStore: () => new FileIntentStore(intentFile),
    agentState: () => agentState,
    log,
  });

  let n = 0;
  const send = async (method: string, payload: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): Promise<unknown> => {
    n += 1;
    const raw = JSON.stringify({
      bridgeVersion: BRIDGE_VERSION,
      requestId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
      rendererSessionId: SESSION,
      method,
      timeoutMs: 1000,
      payload,
      ...extra,
    });
    try {
      const out = await dispatcher.dispatch(raw, ctx);
      frames.push(JSON.stringify(out));
      return out;
    } catch (e) {
      errors.push(e instanceof Error ? `${e.name}: ${e.message}` : String(e));
      throw e;
    }
  };
  const signIn = async (): Promise<void> => {
    const pending = send("auth.signIn");
    await settle();
    loopback.finish();
    await pending;
    await settle();
  };
  const connectAgent = async (): Promise<void> => {
    const link = createAgentLink({
      connect: () => stream,
      clock,
      clientInstanceId: "11111111-1111-4111-8111-111111111111",
      clientBuildHash: async () => "b".repeat(64),
      clientProcessId: 42,
      log,
      onReady: (channel) => sync.v?.agentReady(channel),
      onClosed: () => sync.v?.agentGone(),
    });
    const connection = link({ pipePath: "\\\\.\\pipe\\mach-bim-agent-" + "0".repeat(32), expectedAgentBuildHash: AGENT_HASH, childPid: 1 }, {
      ready: () => void (agentState = "READY"),
      offline: () => void (agentState = "OFFLINE"),
      incompatible: () => void (agentState = "OFFLINE"),
    });
    cleanups.push(() => connection.close());
    await settle();
  };

  return { clock, vault, vaultWrites, intentFile, logs, frames, errors, requests, issued, replies, pipe, agent, send, signIn, connectAgent };
}

const cleanups: (() => void)[] = [];
beforeEach(() => {
  // Also controls the dispatcher, backend forwarder and logout deadlines.
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("device token sentinel across the wired main graph", () => {
  it("never exposes a device token outside the vault entry and the agent set frame", async () => {
    const t = build();
    const deviceCred = async () => t.vault.get(DEVICE_CREDENTIAL_KEY);
    const setFrames = () => t.pipe.filter((f) => f.method === SET_METHOD);
    const thrown: string[] = [];
    const call = async (method: string, payload?: Record<string, unknown>, extra?: Record<string, unknown>) => {
      try {
        return await t.send(method, payload, extra);
      } catch (e) {
        thrown.push(e instanceof Error ? e.message : String(e));
        return undefined;
      }
    };

    // 1. Sign in, agent READY, enroll ok.
    await t.signIn();
    await t.connectAgent();
    await settle();
    const enrolled = await deviceCred();
    expect(enrolled).toMatch(/^SENTINEL-ENROLL-/);
    expect(setFrames().at(-1)?.raw).toContain(enrolled);
    const enrollRequest = t.requests.find((r) => r.url.endsWith("/v2/devices") && r.method === "POST")!;
    expect(enrollRequest.headers.get("authorization")).toBe(`Bearer ${USER_SENTINEL}`);

    // 2. Advance 25 h, rotate ok. The rotate bearer is the device credential, never the user token.
    await t.clock.advance(25 * H);
    const rotateRequests = t.requests.filter((r) => r.url.endsWith("/credential-rotations"));
    expect(rotateRequests).toHaveLength(1);
    expect(rotateRequests[0]!.headers.get("authorization")).toBe(`Bearer ${enrolled}`);
    const rotated = await deviceCred();
    expect(rotated).toMatch(/^SENTINEL-ROTATE-/);
    expect(setFrames().at(-1)?.raw).toContain(rotated);

    // 3. Rotate 401, then enroll ok again.
    t.replies.rotate.push(() => json(401, { code: "UNAUTHENTICATED", message: "m", correlationId: "00000000-0000-4000-8000-000000000001", retryable: false }));
    await t.clock.advance(25 * H);
    const reenrolled = await deviceCred();
    expect(reenrolled).toMatch(/^SENTINEL-ENROLL-/);
    expect(reenrolled).not.toBe(enrolled);
    expect(t.replies.rotate).toHaveLength(0);
    expect(t.requests.filter((r) => r.url.endsWith("/credential-rotations")).map((r) => r.headers.get("authorization")))
      .toEqual([`Bearer ${enrolled}`, `Bearer ${rotated}`]);

    // 4. Enroll with a malformed body and with a 500. Each hourly check sees no credential and enrolls.
    await t.vault.delete(DEVICE_CREDENTIAL_KEY);
    const malformedToken = "SENTINEL-ENROLL-00000000-0000-4000-8000-0000000000ff";
    t.issued.push(malformedToken);
    t.replies.enroll.push(() => json(201, { credential: { token: malformedToken }, credentialMetadata: "not-an-object" }));
    await t.clock.advance(H);
    expect(t.replies.enroll).toHaveLength(0);
    expect(await deviceCred()).toBeUndefined();
    t.replies.enroll.push(() => new Response(`upstream says ${reenrolled}`, { status: 500 }));
    await t.clock.advance(H);
    expect(t.replies.enroll).toHaveLength(0);
    expect(await deviceCred()).toBeUndefined();

    // 5. Agent hand-off `set` answers with an error; the enrollment itself still succeeds.
    t.agent.setReply = "error";
    const logCount = t.logs.length;
    await t.clock.advance(H);
    const handedOffWithError = await deviceCred();
    expect(handedOffWithError).toMatch(/^SENTINEL-ENROLL-/);
    t.agent.setReply = "ok";
    expect(setFrames().at(-1)?.raw).toContain(handedOffWithError);
    expect(t.logs.slice(logCount)).toContain("device.sync SET_FAILED");

    // Exercise renderer reads while the vault still contains a device token.
    expect(await call("shared.listDevices", { query: {} })).toMatchObject({ ok: true });
    expect(await call("desktop.bootstrap")).toMatchObject({ ok: true, result: { agentState: "READY", authState: "SIGNED_IN" } });

    // 6. Sign out clears the agent but keeps the enrollment.
    const clearFrames = () => t.pipe.filter((f) => f.method === "agent.clearDeviceCredential");
    const clearsBeforeSignOut = clearFrames().length;
    expect(await t.send("auth.signOut")).toMatchObject({ ok: true });
    await settle();
    expect(clearFrames()).toHaveLength(clearsBeforeSignOut + 1);
    expect(await deviceCred()).toBe(handedOffWithError);

    // 7. Sign in again, then revoke this device. The latest sentinel is in the vault and the pipe before cleanup.
    await t.signIn();
    const latest = await deviceCred();
    expect(latest).toBeDefined();
    expect(setFrames().at(-1)?.raw).toContain(latest);
    const ownId = (await t.vault.get(DEVICE_ID_KEY))!;
    const clearsBeforeRevoke = clearFrames().length;
    expect(await call("shared.revokeDevice", { path: { deviceId: ownId }, header: {} }, { intentId: "00000000-0000-4000-8000-0000000000e1" }))
      .toMatchObject({ ok: true, result: { deviceId: ownId, status: "REVOKED" } });
    await settle();
    expect(await deviceCred()).toBeUndefined();
    expect(clearFrames()).toHaveLength(clearsBeforeRevoke + 1);

    // 8. Bridge calls that return data to the renderer.
    expect(await call("shared.listDevices", { query: {} })).toMatchObject({ ok: true });
    const bootstrap = await call("desktop.bootstrap");
    expect(bootstrap).toMatchObject({ ok: true });

    // Sentinel search. Presence checks above prove the search can see a token.
    const intentContent = readFileSync(t.intentFile, "utf8");
    expect(intentContent.length).toBeGreaterThan(0);
    const surfaces: Record<string, string> = {
      logs: t.logs.join("\n"),
      frames: t.frames.join("\n"),
      errors: [...t.errors, ...thrown].join("\n"),
      intentStore: intentContent,
      bootstrap: JSON.stringify(bootstrap),
    };
    expect(t.issued.length).toBeGreaterThanOrEqual(5);
    expect(t.logs.length).toBeGreaterThan(0);
    expect(t.frames.length).toBeGreaterThan(0);
    for (const [name, text] of Object.entries(surfaces)) {
      for (const token of [...t.issued, USER_SENTINEL]) expect(text.includes(token), `${name} leaks ${token}`).toBe(false);
      expect(text).not.toMatch(/SENTINEL-(ENROLL|ROTATE|USER)-/);
    }

    for (const [key, value] of t.vaultWrites.mock.calls) {
      if (key !== DEVICE_CREDENTIAL_KEY) expect(value).not.toMatch(/SENTINEL-(ENROLL|ROTATE)-/);
    }

    // On the pipe, device tokens appear only in set request frames.
    for (const f of t.pipe) {
      if (f.method === SET_METHOD) continue;
      expect(f.raw, `pipe frame ${f.method}`).not.toMatch(/SENTINEL-/);
    }
    // No request except the rotate carries a device token, and none but enroll/list/revoke carries the user token.
    for (const r of t.requests) {
      const isRotate = r.url.endsWith("/credential-rotations");
      const text = `${r.url}\n${r.body}\n${[...r.headers.values()].join("\n")}`;
      if (isRotate) expect(text).not.toContain(USER_SENTINEL);
      else expect(text).not.toMatch(/SENTINEL-(ENROLL|ROTATE)-/);
    }
  });
});
