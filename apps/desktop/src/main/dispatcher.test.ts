import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as bridgeCore from "@mach-bim/bridge-core";
import { BRIDGE_VERSION, FileIntentStore, IntentStoreCorruptError, IntentStoreLockedError, createDispatcher, InFlightTracker, systemClock } from "@mach-bim/bridge-core";
import type { FrameContext, ReleasePhase } from "@mach-bim/bridge-core";
import { validate } from "@mach-bim/contracts";
import { AuthSession, InMemoryCredentialVault, LoopbackCallbackError, refreshTokenKey, startLoopbackCallback } from "@mach-bim/desktop-auth";
import type { LoopbackCallback } from "@mach-bim/desktop-auth";
import { createAuthController } from "./auth.js";
import type { AbortableTokenFetch } from "./auth.js";
import type { BackendFetch } from "./backend-forwarder.js";
import { FORWARDED_METHODS, createAppDispatcher, openIntentStore } from "./dispatcher.js";
import type { DesktopConfig } from "./desktop-config.js";

const SESSION = "00000000-0000-4000-8000-000000000101";
const ID = "00000000-0000-4000-8000-0000000000aa";
const SUB = "00000000-0000-4000-8000-0000000000bb";
const NOW = 1_800_000_000_000;
const ctx: FrameContext = {
  expectedSessionId: SESSION,
  sender: { webContentsId: 3, frameId: 1, isMainFrame: true, origin: "app://mach-bim" },
  boundWebContentsId: 3,
  boundFrameId: 1,
};
const config: DesktopConfig = {
  issuer: "https://idp.example",
  authorizationEndpoint: "https://idp.example/authorize",
  tokenEndpoint: "https://idp.example/token",
  clientId: "desktop",
  scopes: ["openid"],
  apiBaseUrl: "https://api.example",
};
const frame = (method: string, payload: Record<string, unknown> = {}, n = 1) =>
  JSON.stringify({
    bridgeVersion: BRIDGE_VERSION,
    requestId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    rendererSessionId: SESSION,
    method,
    timeoutMs: 1000,
    payload,
  });
const tick = () => new Promise((r) => setTimeout(r, 0));

function setup(opts: { config?: DesktopConfig | undefined; enabledPhases?: ReadonlySet<ReleasePhase> } = {}) {
  const vault = new InMemoryCredentialVault();
  let now = NOW;
  const session = new AuthSession({ vault, now: () => now });
  let resolve!: (v: { code: string }) => void;
  let reject!: (e: Error) => void;
  const result = new Promise<{ code: string }>((res, rej) => ((resolve = res), (reject = rej)));
  result.catch(() => undefined);
  const loopback: LoopbackCallback = {
    redirectUri: "http://127.0.0.1:5555/callback",
    result,
    cancel: () => reject(new LoopbackCallbackError("AUTH_CANCELLED")),
  };
  let nonce = "";
  const openBrowser = vi.fn(async (url: string) => {
    nonce = new URL(url).searchParams.get("nonce") ?? "";
  });
  let gate: Promise<void> = Promise.resolve();
  const tokenFetch = vi.fn<AbortableTokenFetch>(async () => {
    await gate;
    const claims = { iss: config.issuer, aud: config.clientId, nonce, sub: SUB, iat: NOW / 1000, exp: NOW / 1000 + 600 };
    const id_token = `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ access_token: "AT-secret", refresh_token: "RT-secret", id_token, token_type: "Bearer", expires_in: 3600 }),
    };
  });
  const controller = createAuthController({
    config: "config" in opts ? opts.config : config,
    session,
    openBrowser,
    fetch: tokenFetch,
    now: () => now,
    startLoopback: async () => loopback,
  });
  const backendFetch = vi.fn<BackendFetch>(async () => new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 }));
  const dispatcher = createAppDispatcher(opts.enabledPhases, {
    auth: { controller, session },
    backend: { baseUrl: config.apiBaseUrl, fetch: backendFetch },
  });
  const send = (method: string, payload?: Record<string, unknown>, n?: number) => dispatcher.dispatch(frame(method, payload, n), ctx);
  return {
    send,
    controller,
    session,
    vault,
    openBrowser,
    tokenFetch,
    backendFetch,
    advanceTime: (ms: number) => { now += ms; },
    returnFromBrowser: () => resolve({ code: "the-code" }),
    holdTokenResponse: () => {
      let release!: () => void;
      gate = new Promise<void>((r) => (release = r));
      return release;
    },
  };
}

describe("app dispatcher auth flow", () => {
  it.each(["phase", "expiry"] as const)("disables every forwarded method when the %s gate closes", async (gate) => {
    const t = setup(gate === "phase" ? { enabledPhases: new Set(["P1"]) } : {});
    await t.send("auth.signIn", {}, 1);
    t.returnFromBrowser();
    await tick();
    if (gate === "expiry") t.advanceTime(3_600_000);
    const boot = await t.send("desktop.bootstrap", {}, 2);
    expect(boot).toMatchObject({ result: { authState: gate === "phase" ? "SIGNED_IN" : "EXPIRED" } });
    if (!boot?.ok) throw new Error("Expected bootstrap success");
    expect(validate("desktop-bootstrap", boot.result).ok).toBe(true);
    for (const [i, method] of FORWARDED_METHODS.entries()) {
      // shared.listDevices is a P1 operation, so a P1-only phase gate leaves it enabled.
      if (gate === "phase" && method === "shared.listDevices") continue;
      expect(boot.result).not.toMatchObject({ enabledMethods: expect.arrayContaining([method]) });
      expect(await t.send(method, {}, i + 3)).toMatchObject({ ok: false, error: { code: "CAPABILITY_NOT_ENABLED" } });
    }
    expect(t.backendFetch).not.toHaveBeenCalled();
  });

  it("preserves the backend ETag through authenticated dispatch", async () => {
    const t = setup();
    await t.send("auth.signIn", {}, 1);
    t.returnFromBrowser();
    await tick();
    const etag = 'W/"revision-7"';
    t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200, headers: { etag } }));
    expect(await t.send("shared.listProjects", {}, 2)).toMatchObject({ ok: true, etag });
  });

  it("auth.signIn returns AUTHENTICATING at once; bootstrap reports SIGNED_IN after the callback", async () => {
    const t = setup();
    const res = await t.send("auth.signIn", {}, 1);
    expect(validate("desktop-result", res).ok).toBe(true);
    expect(res).toMatchObject({ ok: true, result: { authState: "AUTHENTICATING" } });
    t.returnFromBrowser();
    await tick();
    const boot = await t.send("desktop.bootstrap", {}, 2);
    expect(boot).toMatchObject({ ok: true, result: { authState: "SIGNED_IN", userId: SUB } });
    expect((boot as { result: { enabledMethods: string[] } }).result.enabledMethods).toEqual(expect.arrayContaining([...FORWARDED_METHODS, "auth.signOut"]));
    const text = JSON.stringify([res, boot]);
    for (const secret of ["AT-secret", "RT-secret", "the-code", "id_token"]) expect(text).not.toContain(secret);
  });

  it("opens the browser once for two concurrent auth.signIn calls; both return AUTHENTICATING", async () => {
    const t = setup();
    const [ra, rb] = await Promise.all([t.send("auth.signIn", {}, 1), t.send("auth.signIn", {}, 2)]);
    expect(ra).toMatchObject({ ok: true, result: { authState: "AUTHENTICATING" } });
    expect(rb).toMatchObject({ ok: true, result: { authState: "AUTHENTICATING" } });
    expect(t.openBrowser).toHaveBeenCalledTimes(1);
  });

  it("auth.signOut with a stalled token fetch returns SIGNED_OUT at once and discards the late response", async () => {
    const t = setup();
    const release = t.holdTokenResponse();
    await t.send("auth.signIn", {}, 1);
    t.returnFromBrowser();
    await tick();
    expect(t.tokenFetch).toHaveBeenCalledTimes(1);
    const out = await t.send("auth.signOut", {}, 2);
    expect(out).toMatchObject({ ok: true, result: { authState: "SIGNED_OUT" } });
    expect(t.tokenFetch.mock.calls[0]![1].signal.aborted).toBe(true);
    release();
    await tick();
    expect(await t.send("desktop.bootstrap", {}, 3)).toMatchObject({ result: { authState: "SIGNED_OUT" } });
    expect(await t.vault.get(refreshTokenKey(SUB))).toBeUndefined();
    expect(t.session.getAccessToken()).toBeUndefined();
  });

  it("signed out: every forwarded method is CAPABILITY_NOT_ENABLED and nothing is fetched", async () => {
    const t = setup();
    for (const [i, method] of FORWARDED_METHODS.entries()) {
      expect(await t.send(method, {}, i + 1)).toMatchObject({ ok: false, statusCode: 403, error: { code: "CAPABILITY_NOT_ENABLED" } });
    }
    expect(t.backendFetch).not.toHaveBeenCalled();
    expect(t.tokenFetch).not.toHaveBeenCalled();
  });

  it("signed in: shared.listProjects reaches the backend with the bearer token", async () => {
    const t = setup();
    await t.send("auth.signIn", {}, 1);
    t.returnFromBrowser();
    await tick();
    const res = await t.send("shared.listProjects", {}, 2);
    expect(res).toMatchObject({ ok: true, result: { items: [] } });
    expect(t.backendFetch).toHaveBeenCalledTimes(1);
    const [, init] = t.backendFetch.mock.calls[0]!;
    expect(init.headers["Authorization"]).toBe("Bearer AT-secret");
  });

  const U1 = "00000000-0000-4000-8000-000000000001";
  const U2 = "00000000-0000-4000-8000-000000000002";
  const NEW_READS: Record<string, { payload: Record<string, unknown>; path: string }> = {
    "shared.listDocuments": { payload: { path: { projectId: U1 }, query: { limit: 5 } }, path: `/projects/${U1}/documents?limit=5` },
    "shared.getDocument": { payload: { path: { projectId: U1, documentId: U2 } }, path: `/projects/${U1}/documents/${U2}` },
    "shared.getDocumentPages": { payload: { path: { projectId: U1, revisionId: U2 } }, path: `/projects/${U1}/document-revisions/${U2}/pages` },
    "shared.listReferences": { payload: { path: { projectId: U1 } }, path: `/projects/${U1}/references` },
    "shared.getSettings": { payload: { path: { scopeId: U1 } }, path: `/settings/${U1}` },
    "shared.readAudit": { payload: { path: { projectId: U1 } }, path: `/projects/${U1}/audit` },
    "shared.listDevices": { payload: { query: { status: "ACTIVE" } }, path: "/devices?status=ACTIVE" },
    "shared.listFindings": { payload: { path: { projectId: U1, runId: U2 } }, path: `/projects/${U1}/checks/${U2}/findings` },
    "shared.listFamilies": { payload: { query: { q: "a b" } }, path: "/families?q=a%20b" },
    "shared.listQtoRows": { payload: { path: { projectId: U1, runId: U2 } }, path: `/projects/${U1}/qto-runs/${U2}/rows` },
    "shared.getOperation": { payload: { path: { projectId: U1, operationId: U2 } }, path: `/projects/${U1}/operations/${U2}` },
  };

  it.each(Object.entries(NEW_READS))("signed in: %s issues one GET to its route", async (method, { payload, path }) => {
    const t = setup();
    await t.send("auth.signIn", {}, 1);
    t.returnFromBrowser();
    await tick();
    t.backendFetch.mockClear();
    await t.send(method, payload, 2);
    expect(t.backendFetch).toHaveBeenCalledTimes(1);
    const [url, init] = t.backendFetch.mock.calls[0]!;
    expect(init.method).toBe("GET");
    expect(url).toBe(`https://api.example/v2${path}`);
    const boot = await t.send("desktop.bootstrap", {}, 3);
    expect(boot).toMatchObject({ result: { enabledMethods: expect.arrayContaining([method]) } });
  });

  it("signed out: bootstrap omits the newly forwarded methods", async () => {
    const t = setup();
    const boot = await t.send("desktop.bootstrap", {}, 1);
    for (const method of Object.keys(NEW_READS)) {
      expect(boot).not.toMatchObject({ result: { enabledMethods: expect.arrayContaining([method]) } });
    }
  });

  it("shared.listQtoRows rejects limit 0 and 101 before any fetch and passes nextCursor through", async () => {
    const t = setup();
    await t.send("auth.signIn", {}, 1);
    t.returnFromBrowser();
    await tick();
    t.backendFetch.mockClear();
    const path = { projectId: U1, runId: U2 };
    for (const [i, limit] of [0, 101].entries()) {
      expect(await t.send("shared.listQtoRows", { path, query: { limit } }, i + 2)).toMatchObject({ ok: false, error: { code: "VALIDATION_FAILED" } });
    }
    expect(t.backendFetch).not.toHaveBeenCalled();
    const nextCursor = "  eyJ+/=Zg%3D==  ";
    t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify({ items: [], nextCursor, snapshotToken: "s" }), { status: 200 }));
    expect(await t.send("shared.listQtoRows", { path }, 4)).toMatchObject({ ok: true, result: { nextCursor } });
  });

  it("a response failing the resultSchema yields 500 INTERNAL", async () => {
    const t = setup();
    await t.send("auth.signIn", {}, 1);
    t.returnFromBrowser();
    await tick();
    t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify({ items: "nope" }), { status: 200 }));
    const res = await t.send("shared.listQtoRows", { path: { projectId: U1, runId: U2 } }, 2);
    expect(res).toMatchObject({ ok: false, statusCode: 500, error: { code: "INTERNAL" } });
    expect(JSON.stringify(res)).not.toContain("nope");
  });

  it.each(["shared.getSourceDownload", "shared.getEntitlements", "shared.getEvents"])("signed in: %s stays CAPABILITY_NOT_ENABLED", async (method) => {
    const t = setup();
    await t.send("auth.signIn", {}, 1);
    t.returnFromBrowser();
    await tick();
    t.backendFetch.mockClear();
    expect(await t.send(method, {}, 2)).toMatchObject({ ok: false, error: { code: "CAPABILITY_NOT_ENABLED" } });
    expect(t.backendFetch).not.toHaveBeenCalled();
  });

  it("missing config: auth.signIn is CAPABILITY_NOT_ENABLED and the app still answers bootstrap", async () => {
    const t = setup({ config: undefined });
    expect(await t.send("auth.signIn", {}, 1)).toMatchObject({ ok: false, error: { code: "CAPABILITY_NOT_ENABLED" } });
    expect(await t.send("desktop.bootstrap", {}, 2)).toMatchObject({ ok: true, result: { authState: "SIGNED_OUT" } });
    expect(t.openBrowser).not.toHaveBeenCalled();
  });

  it("without auth deps neither auth method is enabled", async () => {
    const d = createAppDispatcher();
    expect(await d.dispatch(frame("auth.signIn"), ctx)).toMatchObject({ ok: false, error: { code: "CAPABILITY_NOT_ENABLED" } });
  });

  it("no callback within the TTL: bootstrap reports SIGNED_OUT and the loopback is closed", async () => {
    const timers: Array<() => void> = [];
    const session = new AuthSession({ vault: new InMemoryCredentialVault(), now: () => NOW });
    let redirect = "";
    const controller = createAuthController({
      config,
      session,
      openBrowser: async (url) => {
        redirect = new URL(url).searchParams.get("redirect_uri")!;
      },
      fetch: vi.fn<AbortableTokenFetch>(),
      now: () => NOW,
      startLoopback: (o) => startLoopbackCallback({ ...o, clock: { setTimeout: (fn) => (timers.push(fn), timers.length), clearTimeout: () => undefined } }),
    });
    const dispatcher = createAppDispatcher(undefined, { auth: { controller, session } });
    const send = (m: string, n: number) => dispatcher.dispatch(frame(m, {}, n), ctx);
    expect(await send("auth.signIn", 1)).toMatchObject({ result: { authState: "AUTHENTICATING" } });
    timers[0]!();
    await tick();
    expect(await send("desktop.bootstrap", 2)).toMatchObject({ result: { authState: "SIGNED_OUT" } });
    await expect(fetch(redirect)).rejects.toThrow();
  });

  it("an http://127.0.0.1 apiBaseUrl reaches the forwarder only with allowInsecureLoopback", async () => {
    for (const allow of [true, false]) {
      const t = setup();
      const backendFetch = vi.fn(async () => new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 }));
      const dispatcher = createAppDispatcher(undefined, {
        auth: { controller: t.controller, session: t.session },
        backend: { baseUrl: "http://127.0.0.1:8000", fetch: backendFetch, allowInsecureLoopback: allow },
      });
      await dispatcher.dispatch(frame("auth.signIn", {}, 1), ctx);
      t.returnFromBrowser();
      await tick();
      const res = await dispatcher.dispatch(frame("shared.listProjects", {}, 2), ctx);
      if (allow) {
        expect(res).toMatchObject({ ok: true });
        expect(backendFetch).toHaveBeenCalledTimes(1);
      } else {
        expect(res).toMatchObject({ ok: false });
        expect(backendFetch).not.toHaveBeenCalled();
      }
    }
  });
});

describe("intent store wiring", () => {
  it("resolves the current IdP subject only while signed in", async () => {
    // Capture the composition boundary without enabling any forwarded mutation.
    const create = vi.spyOn(bridgeCore, "createDispatcher");
    try {
      const t = setup();
      const options = create.mock.calls.at(-1)?.[0];
      const actor = options?.actorId;
      if (typeof actor !== "function") throw new Error("Expected an actor resolver");
      expect(actor()).toBeUndefined();
      for (const userId of ["idp|actor-A", "idp|actor-B"]) {
        await t.session.signIn({ accessToken: "synthetic-token", userId, expiresAt: NOW + 1000, capabilities: [] });
        expect(actor()).toBe(userId);
      }
      t.advanceTime(1000);
      expect(t.session.principalSummary().userId).toBe("idp|actor-B");
      expect(actor()).toBeUndefined();
      await t.session.clear();
      expect(actor()).toBeUndefined();
    } finally {
      create.mockRestore();
    }
  });

  it("never logs arbitrary error properties when opening the store fails", () => {
    const log = vi.fn();
    const error = new Error("/secret/path contents");
    error.name = "secret file contents";
    openIntentStore(() => { throw error; }, log);
    expect(log).toHaveBeenCalledExactlyOnceWith("Intent store unavailable; mutations are disabled");
  });

  it.each([
    new IntentStoreLockedError("/secret/path"),
    new IntentStoreCorruptError("/secret/path", "secret contents"),
  ])("keeps bootstrap working and fails mutations closed on $name", async (error) => {
    const log = vi.fn();
    const create = vi.spyOn(bridgeCore, "createDispatcher");
    const { dispatcher, options } = (() => {
      try {
        const dispatcher = createAppDispatcher(undefined, {
          createIntentStore: () => { throw error; },
          log,
        });
        const options = create.mock.calls.at(-1)?.[0];
        if (!options) throw new Error("Expected dispatcher options");
        return { dispatcher, options };
      } finally {
        create.mockRestore();
      }
    })();
    expect(await dispatcher.dispatch(frame("desktop.bootstrap"), ctx)).toMatchObject({ ok: true });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]?.[0]).not.toContain("secret");

    const handler = vi.fn();
    const failing = createDispatcher({
      policy: { enabledPhases: new Set(["P1", "P2", "P3"]), authState: "SIGNED_IN", userCapabilities: new Set() },
      intentStore: options.intentStore,
      inFlight: new InFlightTracker(),
      clock: systemClock,
      actorId: () => "A",
      handlers: { "shared.transitionIssue": handler },
    });
    const id = "00000000-0000-4000-8000-0000000000aa";
    const res = await failing.dispatch(
      JSON.stringify({
        bridgeVersion: BRIDGE_VERSION,
        requestId: "00000000-0000-4000-8000-000000000001",
        rendererSessionId: SESSION,
        method: "shared.transitionIssue",
        intentId: "00000000-0000-4000-8000-0000000000bb",
        timeoutMs: 1000,
        payload: {
          path: { projectId: id, issueId: id },
          header: { "If-Match": '"1"' },
          body: { action: "START", note: "n", evidenceRevisionIds: [] },
        },
      }),
      ctx,
    );
    expect(res).toMatchObject({ statusCode: 500, error: { code: "INTERNAL", retryable: false } });
    expect(handler).not.toHaveBeenCalled();
  });

  it("persists a claimed intent across store instances", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "intents-"));
    try {
      const file = path.join(dir, "intents.json");
      const record = { method: "shared.transitionIssue", payloadHash: "h", idempotencyKey: "k" };
      const first = new FileIntentStore(file);
      expect(await first.claim("scope", record)).toEqual({ claimed: true });
      await first.close();
      const second = new FileIntentStore(file);
      expect(await second.claim("scope", record)).toMatchObject({ claimed: false });
      await second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
