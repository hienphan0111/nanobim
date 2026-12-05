import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { LocalRequestOutcome } from "./agent-link.js";
import { ViewpointImageAssets } from "./viewpoint-image-assets.js";
import * as bridgeCore from "@mach-bim/bridge-core";
import { BRIDGE_VERSION, FileIntentStore, IntentStoreCorruptError, IntentStoreLockedError, createDispatcher, InFlightTracker, systemClock } from "@mach-bim/bridge-core";
import type { Dispatcher, FrameContext, ReleasePhase } from "@mach-bim/bridge-core";
import { validate } from "@mach-bim/contracts";
import { AuthSession, InMemoryCredentialVault, LoopbackCallbackError, refreshTokenKey, startLoopbackCallback } from "@mach-bim/desktop-auth";
import type { LoopbackCallback } from "@mach-bim/desktop-auth";
import { createAuthController } from "./auth.js";
import type { AbortableTokenFetch } from "./auth.js";
import type { BackendFetch } from "./backend-forwarder.js";
import { createDeviceAgentSync } from "./device-agent-sync.js";
import { createDeviceEnrollment } from "./device-enrollment.js";
import { FORWARDED_METHODS, FORWARDED_MUTATIONS, createAppDispatcher, openIntentStore } from "./dispatcher.js";
import type { AppDispatcherDeps } from "./dispatcher.js";
import type { DesktopConfig } from "./desktop-config.js";
import { providerCredentialMessages } from "./messages.js";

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

function setup(
  opts: { config?: DesktopConfig | undefined; enabledPhases?: ReadonlySet<ReleasePhase>; exporter?: AppDispatcherDeps["exporter"]; uploader?: AppDispatcherDeps["uploader"]; extra?: Partial<AppDispatcherDeps> } = {},
) {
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
  let subject = SUB;
  const tokenFetch = vi.fn<AbortableTokenFetch>(async () => {
    await gate;
    const claims = { iss: config.issuer, aud: config.clientId, nonce, sub: subject, iat: NOW / 1000, exp: NOW / 1000 + 600 };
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
  /** GET /me, answered apart from `backendFetch` so call-count assertions on other routes stay exact. */
  const meFetch = vi.fn<BackendFetch>(
    async () => new Response(JSON.stringify({ userId: subject, displayName: "Tester", email: "t@example.invalid" }), { status: 200 }),
  );
  const routedFetch: BackendFetch = (url, init) => (url.endsWith("/me") ? meFetch(url, init) : backendFetch(url, init));
  const dispatcher = createAppDispatcher(opts.enabledPhases, {
    auth: { controller, session },
    backend: { baseUrl: config.apiBaseUrl, fetch: routedFetch },
    ...(opts.exporter ? { exporter: opts.exporter } : {}),
    ...(opts.uploader ? { uploader: opts.uploader } : {}),
    ...opts.extra,
  });
  const send = (method: string, payload?: Record<string, unknown>, n?: number) => dispatcher.dispatch(frame(method, payload, n), ctx);
  return {
    send,
    dispatch: (raw: string) => dispatcher.dispatch(raw, ctx),
    controller,
    session,
    vault,
    openBrowser,
    tokenFetch,
    backendFetch,
    meFetch,
    advanceTime: (ms: number) => { now += ms; },
    /** The IdP subject the next completed sign-in yields. */
    nextSubject: (sub: string) => { subject = sub; },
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
    for (const [i, method] of [...FORWARDED_METHODS, ...FORWARDED_MUTATIONS, "shared.getEntitlements"].entries()) {
      // shared.listDevices, listModels and bindModel are P1 operations, so a P1-only phase gate leaves them enabled.
      if (gate === "phase" && ["shared.listDevices", "shared.listModels", "shared.bindModel", "shared.getCurrentUser"].includes(method)) continue;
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

  describe("backend user id in desktop.bootstrap", () => {
    const U = "00000000-0000-4000-8000-0000000000a1";
    const U2 = "00000000-0000-4000-8000-0000000000a2";
    const reply = (userId: string) => new Response(JSON.stringify({ userId, displayName: "N", email: "n@example.invalid" }), { status: 200 });
    const error500 = () =>
      new Response(JSON.stringify({ code: "INTERNAL", message: "boom", correlationId: "c-1", retryable: true }), { status: 500 });
    const signIn = async (t: ReturnType<typeof setup>) => {
      await t.send("auth.signIn", {}, 1);
      t.returnFromBrowser();
      await tick();
    };
    const userIdOf = async (t: ReturnType<typeof setup>, n: number) =>
      (await t.send("desktop.bootstrap", {}, n) as { result: { userId: string | null } }).result.userId;

    it("reports the backend user id, not the IdP subject, and looks it up once", async () => {
      const t = setup();
      t.meFetch.mockImplementation(async () => reply(U));
      await signIn(t);
      expect(await userIdOf(t, 2)).toBe(U);
      expect(await userIdOf(t, 3)).toBe(U);
      expect(t.meFetch).toHaveBeenCalledTimes(1);
      expect(t.meFetch.mock.calls[0]![1].headers["Authorization"]).toBe("Bearer AT-secret");
    });

    it("is null on a backend 500, keeps the session, and retries on the next bootstrap", async () => {
      const t = setup();
      t.meFetch.mockResolvedValueOnce(error500());
      await signIn(t);
      const first = (await t.send("desktop.bootstrap", {}, 2)) as { result: { authState: string; userId: string | null } };
      expect(first.result).toMatchObject({ authState: "SIGNED_IN", userId: null });
      t.meFetch.mockImplementation(async () => reply(U));
      expect(await userIdOf(t, 3)).toBe(U);
      expect(t.meFetch).toHaveBeenCalledTimes(2);
    });

    it("clears on sign-out and never shows the first user's id to a second user", async () => {
      const t = setup();
      t.meFetch.mockImplementation(async () => reply(U));
      await signIn(t);
      expect(await userIdOf(t, 2)).toBe(U);
      expect(await t.send("auth.signOut", {}, 3)).toMatchObject({ result: { authState: "SIGNED_OUT", userId: null } });
      expect(await userIdOf(t, 4)).toBeNull();
      t.nextSubject("00000000-0000-4000-8000-0000000000dd");
      t.meFetch.mockResolvedValueOnce(error500());
      await t.send("auth.signIn", {}, 5);
      t.returnFromBrowser();
      await tick();
      expect(await userIdOf(t, 6)).toBeNull();
      t.meFetch.mockImplementation(async () => reply(U2));
      expect(await userIdOf(t, 7)).toBe(U2);
    });

    it("forwards shared.getCurrentUser when signed in and refuses it when signed out", async () => {
      const t = setup();
      expect(await t.send("shared.getCurrentUser", {}, 1)).toMatchObject({ ok: false, error: { code: "CAPABILITY_NOT_ENABLED" } });
      expect(t.meFetch).not.toHaveBeenCalled();
      t.meFetch.mockImplementation(async () => reply(U));
      await signIn(t);
      expect(await t.send("shared.getCurrentUser", {}, 2)).toMatchObject({ ok: true, result: { userId: U, displayName: "N" } });
    });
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
    for (const [i, method] of [...FORWARDED_METHODS, ...FORWARDED_MUTATIONS, "shared.getEntitlements"].entries()) {
      expect(await t.send(method, {}, i + 1)).toMatchObject({ ok: false, statusCode: 403, error: { code: "CAPABILITY_NOT_ENABLED" } });
    }
    expect(t.backendFetch).not.toHaveBeenCalled();
    expect(t.tokenFetch).not.toHaveBeenCalled();
  });

  const exporterFakes = () => ({
    showSaveDialog: vi.fn(async () => ({ canceled: true })),
    fetch: vi.fn(async () => new Response(null)),
    fs: { openTemp: vi.fn(), rename: vi.fn(), unlink: vi.fn() },
    getWindow: () => undefined,
  });

  it("assets.export is CAPABILITY_NOT_ENABLED signed out and enabled once signed in", async () => {
    const exporter = exporterFakes();
    const t = setup({ exporter });
    const payload = { projectId: ID, assetRevisionId: SUB };
    const boot = await t.send("desktop.bootstrap", {}, 1);
    expect(boot).not.toMatchObject({ result: { enabledMethods: expect.arrayContaining(["assets.export"]) } });
    expect(await t.send("assets.export", payload, 2)).toMatchObject({ ok: false, statusCode: 403, error: { code: "CAPABILITY_NOT_ENABLED" } });
    expect(t.backendFetch).not.toHaveBeenCalled();

    await t.send("auth.signIn", {}, 3);
    t.returnFromBrowser();
    await tick();
    const signedIn = await t.send("desktop.bootstrap", {}, 4);
    expect(signedIn).toMatchObject({ result: { enabledMethods: expect.arrayContaining(["assets.export"]) } });
    await t.send("assets.export", payload, 5);
    const [url, init] = t.backendFetch.mock.calls[0]!;
    expect(url).toBe(`https://api.example/v2/projects/${ID}/source-revisions/${SUB}/download`);
    expect(init.headers["Authorization"]).toBe("Bearer AT-secret");
    expect(exporter.fetch).not.toHaveBeenCalled();
  });

  it("assets.uploadViewpointImage is enabled only when signed in and the agent link is present", async () => {
    const local = { agentState: () => "READY" as const, channel: () => ({ request: async () => ({ kind: "UNAVAILABLE" as const }) }) };
    const t = setup({ extra: { local, viewpointUploader: { fetch: vi.fn() } } });
    const boot = await t.send("desktop.bootstrap", {}, 1);
    expect((boot as { result: { enabledMethods: string[] } }).result.enabledMethods).not.toContain("assets.uploadViewpointImage");
    await t.send("auth.signIn", {}, 3);
    t.returnFromBrowser();
    await tick();
    const signedIn = await t.send("desktop.bootstrap", {}, 4);
    expect((signedIn as { result: { enabledMethods: string[] } }).result.enabledMethods).toContain("assets.uploadViewpointImage");
    const noLink = setup({ extra: { local: { agentState: () => "OFFLINE" as const, channel: () => undefined }, viewpointUploader: { fetch: vi.fn() } } });
    await noLink.send("auth.signIn", {}, 3);
    noLink.returnFromBrowser();
    await tick();
    const b = await noLink.send("desktop.bootstrap", {}, 4);
    expect((b as { result: { enabledMethods: string[] } }).result.enabledMethods).not.toContain("assets.uploadViewpointImage");
  });

  it("assets.upload is enabled only when signed in; shared.createUploadIntent is never renderer-callable", async () => {
    const uploader = { registry: new bridgeCore.FileHandleRegistry(), fs: { open: vi.fn() }, fetch: vi.fn() };
    const t = setup({ uploader });
    const payload = { projectId: ID, handleId: SUB, purpose: "DESIGN_DOCUMENT" };
    const boot = await t.send("desktop.bootstrap", {}, 1);
    expect(boot).not.toMatchObject({ result: { enabledMethods: expect.arrayContaining(["assets.upload"]) } });
    expect(await t.send("assets.upload", payload, 2)).toMatchObject({ ok: false, error: { code: "CAPABILITY_NOT_ENABLED" } });

    await t.send("auth.signIn", {}, 3);
    t.returnFromBrowser();
    await tick();
    const signedIn = await t.send("desktop.bootstrap", {}, 4);
    expect(signedIn).toMatchObject({ result: { enabledMethods: expect.arrayContaining(["assets.upload"]) } });
    expect((signedIn as { result: { enabledMethods: string[] } }).result.enabledMethods).not.toContain("shared.createUploadIntent");
    expect(await t.send("assets.upload", payload, 5)).toMatchObject({ ok: false, error: { code: "UPLOAD_HANDLE_INVALID" } });
    expect(t.backendFetch).not.toHaveBeenCalled();
    expect(await t.send("shared.createUploadIntent", { path: { projectId: ID }, body: {} }, 6)).toMatchObject({
      ok: false,
      error: { code: "CAPABILITY_NOT_ENABLED" },
    });
  });

  it("assets.getViewpointImage and shared.getViewpoint are advertised only when signed in; getViewpoint forwards as a read", async () => {
    const images = new ViewpointImageAssets();
    const t = setup({ extra: { local: { agentState: () => "OFFLINE", channel: () => undefined, images }, viewpointImager: { fetch: vi.fn() } } });
    const methods = ["assets.getViewpointImage", "shared.getViewpoint"];
    const boot = await t.send("desktop.bootstrap", {}, 1);
    for (const m of methods) expect(boot).not.toMatchObject({ result: { enabledMethods: expect.arrayContaining([m]) } });
    expect(await t.send("assets.getViewpointImage", { projectId: ID, viewpointId: SUB }, 2)).toMatchObject({ ok: false, error: { code: "CAPABILITY_NOT_ENABLED" } });
    await t.send("auth.signIn", {}, 3);
    t.returnFromBrowser();
    await tick();
    const signedIn = await t.send("desktop.bootstrap", {}, 4);
    for (const m of methods) expect(signedIn).toMatchObject({ result: { enabledMethods: expect.arrayContaining([m]) } });
    t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify({ code: "NOT_FOUND", message: "m", correlationId: ID, retryable: false }), { status: 404 }));
    await t.send("shared.getViewpoint", { path: { projectId: ID, viewpointId: SUB } }, 5);
    const [url, init] = t.backendFetch.mock.calls[0]!;
    expect(url).toBe(`https://api.example/v2/projects/${ID}/viewpoints/${SUB}`);
    expect(init.method).toBe("GET");
    expect(init.headers["Idempotency-Key"]).toBeUndefined();
  });

  it("assets.getIssueEvidenceImage is registered only when signed in", async () => {
    const images = new ViewpointImageAssets();
    const t = setup({ extra: { local: { agentState: () => "OFFLINE", channel: () => undefined, images }, evidenceImager: { fetch: vi.fn() } } });
    const METHOD = "assets.getIssueEvidenceImage";
    const payload = { projectId: ID, issueId: SUB, sourceRevisionId: SUB };
    expect(await t.send("desktop.bootstrap", {}, 1)).not.toMatchObject({ result: { enabledMethods: expect.arrayContaining([METHOD]) } });
    expect(await t.send(METHOD, payload, 2)).toMatchObject({ ok: false, error: { code: "CAPABILITY_NOT_ENABLED" } });
    await t.send("auth.signIn", {}, 3);
    t.returnFromBrowser();
    await tick();
    expect(await t.send("desktop.bootstrap", {}, 4)).toMatchObject({ result: { enabledMethods: expect.arrayContaining([METHOD]) } });
  });

  it("desktop.focusServerViewpoint is advertised only when signed in with an agent link, and needs no intentId", async () => {
    const example = (name: string) => JSON.parse(readFileSync(new URL(`../../../../docs/prd/contracts/examples/${name}.json`, import.meta.url), "utf8"));
    const bridge = example("desktop-focus-server-viewpoint");
    const viewpoint = example("viewpoint");
    const result = example("focus-result");
    const METHOD = "desktop.focusServerViewpoint";
    const advertised = (boot: unknown) => (boot as { result: { enabledMethods: string[] } }).result.enabledMethods.includes(METHOD);
    const request = vi.fn(async (_m: string, _p: object): Promise<LocalRequestOutcome> => ({ kind: "OK", result }));

    const noAgent = setup({ extra: { local: { agentState: () => "OFFLINE", channel: () => undefined } } });
    await noAgent.send("auth.signIn", {}, 1);
    noAgent.returnFromBrowser();
    await tick();
    expect(advertised(await noAgent.send("desktop.bootstrap", {}, 2))).toBe(false);

    const t = setup({ extra: { local: { agentState: () => "READY", channel: () => ({ request }) } } });
    expect(advertised(await t.send("desktop.bootstrap", {}, 1))).toBe(false);
    expect(await t.send(METHOD, bridge.payload, 2)).toMatchObject({ ok: false, error: { code: "CAPABILITY_NOT_ENABLED" } });
    await t.send("auth.signIn", {}, 3);
    t.returnFromBrowser();
    await tick();
    expect(advertised(await t.send("desktop.bootstrap", {}, 4))).toBe(true);

    t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify(viewpoint), { status: 200 }));
    const ok = await t.send(METHOD, bridge.payload, 5);
    expect(ok).toMatchObject({ ok: true, statusCode: 200, result });
    const [url, init] = t.backendFetch.mock.calls[0]!;
    expect(url).toBe(`https://api.example/v2/projects/${bridge.payload.projectId}/viewpoints/${bridge.payload.viewpointId}`);
    expect(init.headers["Idempotency-Key"]).toBeUndefined();
    const [method, sent] = request.mock.calls[0]!;
    expect(method).toBe("agent.focusTarget");
    expect(sent).toMatchObject({ projectId: bridge.payload.projectId, target: viewpoint.target });
    expect((sent as { idempotencyKey: string }).idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);

    // The renderer may not send a target or extra fields.
    request.mockClear();
    t.backendFetch.mockClear();
    expect(await t.send(METHOD, { ...bridge.payload, target: viewpoint.target }, 6)).toMatchObject({ ok: false, error: { code: "VALIDATION_FAILED" } });
    expect(await t.send(METHOD, { ...bridge.payload, extra: 1 }, 7)).toMatchObject({ ok: false, error: { code: "VALIDATION_FAILED" } });
    expect(t.backendFetch).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it("desktop.publishSnapshot needs sign-in and an agent link; the snapshot writes are main-only, reads are forwarded", async () => {
    const example = (name: string) => JSON.parse(readFileSync(new URL(`../../../../docs/prd/contracts/examples/${name}.json`, import.meta.url), "utf8"));
    const METHOD = "desktop.publishSnapshot";
    const advertised = (boot: unknown) => (boot as { result: { enabledMethods: string[] } }).result.enabledMethods.includes(METHOD);
    const request = vi.fn(async (_m: string, _p: object): Promise<LocalRequestOutcome> => ({ kind: "AGENT_ERROR", code: "NOT_FOUND" }));
    const writes = ["shared.createModelSnapshot", "shared.putModelSnapshotPage", "shared.completeModelSnapshot"];
    for (const m of writes) {
      expect(FORWARDED_METHODS).not.toContain(m);
      expect(FORWARDED_MUTATIONS).not.toContain(m);
    }
    expect(FORWARDED_METHODS).toContain("shared.getModelSnapshot");
    expect(FORWARDED_METHODS).toContain("shared.listRulesetVersions");
    expect(FORWARDED_METHODS).toContain("shared.getCheckRun");
    expect(FORWARDED_METHODS).toContain("shared.listCheckRuns");

    const noAgent = setup({ extra: { local: { agentState: () => "OFFLINE", channel: () => undefined } } });
    await noAgent.send("auth.signIn", {}, 1);
    noAgent.returnFromBrowser();
    await tick();
    expect(advertised(await noAgent.send("desktop.bootstrap", {}, 2))).toBe(false);

    const t = setup({ extra: { local: { agentState: () => "READY", channel: () => ({ request }) } } });
    expect(advertised(await t.send("desktop.bootstrap", {}, 1))).toBe(false);
    await t.send("auth.signIn", {}, 3);
    t.returnFromBrowser();
    await tick();
    expect(advertised(await t.send("desktop.bootstrap", {}, 4))).toBe(true);
    expect(await t.send(METHOD, example("desktop-publish-snapshot").payload, 5)).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    for (const [i, m] of writes.entries()) {
      expect(await t.send(m, { path: { projectId: ID }, body: {} }, 6 + i)).toMatchObject({ ok: false, error: { code: "CAPABILITY_NOT_ENABLED" } });
    }
    expect(t.backendFetch).not.toHaveBeenCalled();
    t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify(example("model-snapshot")), { status: 200 }));
    expect(await t.send("shared.getModelSnapshot", { path: { projectId: ID, snapshotId: SUB } }, 10)).toMatchObject({ ok: true });
    expect(t.backendFetch).toHaveBeenCalledTimes(1);
  });

  it("shared.createUploadIntent is not in any forwarded list", () => {
    expect(FORWARDED_METHODS).not.toContain("shared.createUploadIntent");
    expect(FORWARDED_MUTATIONS).not.toContain("shared.createUploadIntent");
  });

  it("shared.enrollDevice and shared.rotateDeviceCredential are never renderer-callable", async () => {
    const t = setup();
    await t.send("auth.signIn", {}, 1);
    t.returnFromBrowser();
    await tick();
    for (const [i, method] of ["shared.enrollDevice", "shared.rotateDeviceCredential"].entries()) {
      expect(FORWARDED_METHODS).not.toContain(method);
      expect(FORWARDED_MUTATIONS).not.toContain(method);
      expect(await t.send(method, {}, 10 + i)).toMatchObject({ ok: false, error: { code: "CAPABILITY_NOT_ENABLED" } });
    }
  });

  it("assets.export stays CAPABILITY_NOT_ENABLED without the exporter wiring", async () => {
    const t = setup();
    await t.send("auth.signIn", {}, 1);
    t.returnFromBrowser();
    await tick();
    const boot = await t.send("desktop.bootstrap", {}, 2);
    expect(boot).not.toMatchObject({ result: { enabledMethods: expect.arrayContaining(["assets.export"]) } });
    expect(await t.send("assets.export", { projectId: ID, assetRevisionId: SUB }, 3)).toMatchObject({
      ok: false,
      error: { code: "CAPABILITY_NOT_ENABLED" },
    });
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
    "shared.listModels": { payload: { path: { projectId: U1 }, query: { limit: 5 } }, path: `/projects/${U1}/models?limit=5` },
    "shared.getConfigVersion": { payload: { path: { projectId: U1 } }, path: `/projects/${U1}/config-versions/current` },
    "shared.listBasisVersions": { payload: { path: { projectId: U1 }, query: { cursor: "abc", limit: 5 } }, path: `/projects/${U1}/basis-versions?cursor=abc&limit=5` },
    "shared.getProject": { payload: { path: { projectId: U1 } }, path: `/projects/${U1}` },
    "shared.listMembers": { payload: { path: { projectId: U1 }, query: { limit: 5, cursor: "abc" } }, path: `/projects/${U1}/members?limit=5&cursor=abc` },
    "shared.getCheckRun": { payload: { path: { projectId: U1, runId: U2 } }, path: `/projects/${U1}/checks/${U2}` },
    "shared.listCheckRuns": { payload: { path: { projectId: U1 }, query: { snapshotId: U2, cursor: "abc", limit: 5 } }, path: `/projects/${U1}/checks?snapshotId=${U2}&cursor=abc&limit=5` },
    "shared.getIssueCounts": { payload: { path: { projectId: U1 } }, path: `/projects/${U1}/issue-counts` },
    "shared.getIssueFindingStatus": { payload: { path: { projectId: U1, issueId: U2 } }, path: `/projects/${U1}/issues/${U2}/finding-status` },
    "shared.listIssueActivity": { payload: { path: { projectId: U1, issueId: U2 }, query: { limit: 5 } }, path: `/projects/${U1}/issues/${U2}/activity?limit=5` },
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

  it("shared.getIssueFindingStatus: bearer, no Idempotency-Key, body unchanged, 404 like getIssue, bad uuid no fetch", async () => {
    const t = setup();
    await t.send("auth.signIn", {}, 1);
    t.returnFromBrowser();
    await tick();
    t.backendFetch.mockClear();
    const body = JSON.parse(readFileSync(new URL("../../../../docs/prd/contracts/examples/issue-finding-status.json", import.meta.url), "utf8"));
    t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify(body), { status: 200 }));
    expect(await t.send("shared.getIssueFindingStatus", { path: { projectId: U1, issueId: U2 } }, 2)).toMatchObject({ ok: true, result: body });
    const [, init] = t.backendFetch.mock.calls[0]!;
    expect(init.headers["Authorization"]).toBe("Bearer AT-secret");
    expect(init.headers["Idempotency-Key"]).toBeUndefined();
    t.backendFetch.mockClear();
    expect(await t.send("shared.getIssueFindingStatus", { path: { projectId: U1, issueId: "nope" } }, 3)).toMatchObject({ ok: false, error: { code: "VALIDATION_FAILED" } });
    expect(t.backendFetch).not.toHaveBeenCalled();
    const nf = () => new Response(JSON.stringify({ code: "NOT_FOUND", message: "m", correlationId: ID, retryable: false }), { status: 404 });
    t.backendFetch.mockResolvedValueOnce(nf());
    const a = await t.send("shared.getIssue", { path: { projectId: U1, issueId: U2 } }, 4);
    t.backendFetch.mockResolvedValueOnce(nf());
    const b = await t.send("shared.getIssueFindingStatus", { path: { projectId: U1, issueId: U2 } }, 5);
    expect(b).toMatchObject({ ok: false, statusCode: 404, error: { code: "NOT_FOUND", message: "m", correlationId: ID, retryable: false } });
    expect(a).toMatchObject({ ok: false, statusCode: 404, error: { code: "NOT_FOUND", message: "m", correlationId: ID, retryable: false } });
  });

  it("signed out: bootstrap omits the newly forwarded methods", async () => {
    const t = setup();
    const boot = await t.send("desktop.bootstrap", {}, 1);
    for (const method of Object.keys(NEW_READS)) {
      expect(boot).not.toMatchObject({ result: { enabledMethods: expect.arrayContaining([method]) } });
    }
  });

  it.each([
    ["shared.getCheckRun", { projectId: U1, runId: U2 }, "check-run.json"],
    ["shared.listCheckRuns", { projectId: U1 }, "check-run-list.json"],
    ["shared.getIssueCounts", { projectId: U1 }, "issue-counts.json"],
    ["shared.getIssueFindingStatus", { projectId: U1, issueId: U2 }, "issue-finding-status.json"],
  ] as const)("%s validates results and rejects extra renderer params before fetching", async (method, path, example) => {
    const t = setup();
    await t.send("auth.signIn", {}, 1);
    t.returnFromBrowser();
    await tick();
    const badPayloads = [
      { path, extra: true },
      { path: { ...path, extra: true } },
      { path, query: { extra: true } },
      { path, header: { "Idempotency-Key": U2 } },
    ];
    for (const [i, payload] of badPayloads.entries()) {
      expect(await t.send(method, payload, i + 2)).toMatchObject({ ok: false, error: { code: "VALIDATION_FAILED" } });
    }
    expect(t.backendFetch).not.toHaveBeenCalled();

    const result = JSON.parse(readFileSync(new URL(`../../../../docs/prd/contracts/examples/${example}`, import.meta.url), "utf8"));
    t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify(result), { status: 200 }));
    expect(await t.send(method, { path }, 6)).toMatchObject({ ok: true, statusCode: 200, result });
    const [url, init] = t.backendFetch.mock.calls[0]!;
    expect(init.headers["Idempotency-Key"]).toBeUndefined();
    // Omitted filters and pagination must stay omitted on the wire.
    expect(new URL(url).search).toBe("");

    t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify({ ...result, extra: true }), { status: 200 }));
    expect(await t.send(method, { path }, 7)).toMatchObject({ ok: false, statusCode: 500, error: { code: "INTERNAL" } });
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
    t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify({ items: [], nextCursor, snapshotToken: "s", filterHash: "a".repeat(64) }), { status: 200 }));
    expect(await t.send("shared.listQtoRows", { path }, 4)).toMatchObject({ ok: true, result: { nextCursor } });
  });

  it("shared.getConfigVersion relays the backend ETag as the frame etag", async () => {
    const t = setup();
    await t.send("auth.signIn", {}, 1);
    t.returnFromBrowser();
    await tick();
    const etag = 'W/"config-3"';
    const result = JSON.parse(readFileSync(new URL("../../../../docs/prd/contracts/examples/config-version.json", import.meta.url), "utf8"));
    t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify(result), { status: 200, headers: { etag } }));
    expect(await t.send("shared.getConfigVersion", { path: { projectId: U1 } }, 2)).toMatchObject({ ok: true, statusCode: 200, etag, result });
  });

  it.each([
    ["shared.getProject", { path: { projectId: U1 } }, 'W/"project-4"', "project.json"],
    ["shared.listMembers", { path: { projectId: U1 }, query: { limit: 5 } }, 'W/"members-2"', "member-list.json"],
  ] as const)("%s relays the ETag as the frame etag without an Idempotency-Key", async (method, payload, etag, example) => {
    const t = setup();
    await t.send("auth.signIn", {}, 1);
    t.returnFromBrowser();
    await tick();
    t.backendFetch.mockClear();
    const result = JSON.parse(readFileSync(new URL(`../../../../docs/prd/contracts/examples/${example}`, import.meta.url), "utf8"));
    t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify(result), { status: 200, headers: { etag } }));
    const res = await t.send(method, payload, 2);
    expect(res).toMatchObject({ ok: true, statusCode: 200, etag, result });
    const [, init] = t.backendFetch.mock.calls[0]!;
    expect(init.method).toBe("GET");
    expect(init.headers["Idempotency-Key"]).toBeUndefined();
  });

  it("shared.getProject and shared.listMembers reject bad payloads before any fetch", async () => {
    const t = setup();
    await t.send("auth.signIn", {}, 1);
    t.returnFromBrowser();
    await tick();
    t.backendFetch.mockClear();
    const bad: [string, Record<string, unknown>][] = [
      ["shared.getProject", { path: { projectId: "nope" } }],
      ["shared.listMembers", { path: { projectId: "nope" } }],
      ["shared.listMembers", { path: { projectId: U1 }, query: { limit: 0 } }],
      ["shared.listMembers", { path: { projectId: U1 }, query: { limit: 101 } }],
    ];
    for (const [i, [method, payload]] of bad.entries()) {
      expect(await t.send(method, payload, i + 2)).toMatchObject({ ok: false, error: { code: "VALIDATION_FAILED" } });
    }
    expect(t.backendFetch).not.toHaveBeenCalled();
  });

  it("shared.listBasisVersions rejects limit 0 and 101 before any fetch", async () => {
    const t = setup();
    await t.send("auth.signIn", {}, 1);
    t.returnFromBrowser();
    await tick();
    t.backendFetch.mockClear();
    for (const [i, limit] of [0, 101].entries()) {
      expect(await t.send("shared.listBasisVersions", { path: { projectId: U1 }, query: { limit } }, i + 2)).toMatchObject({ ok: false, error: { code: "VALIDATION_FAILED" } });
    }
    expect(t.backendFetch).not.toHaveBeenCalled();
  });

  it.each(["shared.getConfigVersion", "shared.listBasisVersions", "shared.getProject", "shared.listMembers"])("%s relays 403/404/409/422 error envelopes unchanged", async (method) => {
    const t = setup();
    await t.send("auth.signIn", {}, 1);
    t.returnFromBrowser();
    await tick();
    for (const [i, status] of [403, 404, 409, 422].entries()) {
      const body = { code: "SOME_CODE", message: "m", correlationId: U2, retryable: false };
      t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
      expect(await t.send(method, { path: { projectId: U1 } }, i + 2)).toMatchObject({ ok: false, statusCode: status, error: body });
    }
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

  it.each(["shared.getSourceDownload", "shared.getEvents"])("signed in: %s stays CAPABILITY_NOT_ENABLED", async (method) => {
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

describe("forwarded mutations", () => {
  const P = "00000000-0000-4000-8000-000000000001";
  const J = "00000000-0000-4000-8000-000000000002";
  const HASH = "a".repeat(64);
  const CORR = "00000000-0000-4000-8000-0000000000f1";
  const INTENT = "00000000-0000-4000-8000-0000000000c1";
  // Independently calculated with Python uuid.uuid5(app namespace, JSON([SUB, INTENT])).
  const EXPECTED_KEY = "fa82dd47-4b4c-59e8-a029-995a81e58e5d";
  const example = (name: string): unknown => JSON.parse(readFileSync(
    new URL(`../../../../docs/prd/contracts/examples/${name}.json`, import.meta.url), "utf8",
  ));
  const ifMatch = { "If-Match": 'W/"revision-7"' };
  // A header object without keys only carries the dispatcher-owned Idempotency-Key (no If-Match).
  const requiresIfMatch = (p: { header?: object }) => p.header !== undefined && Object.keys(p.header).length > 0;
  const mutations: Record<typeof FORWARDED_MUTATIONS[number], {
    httpMethod: string;
    route: string;
    payload: Record<string, unknown>;
    result: string;
    status: number;
  }> = {
    "shared.createIssue": {
      httpMethod: "POST", route: `/projects/${P}/issues`, status: 201, result: "issue",
      payload: { path: { projectId: P }, body: example("issue-create") },
    },
    "shared.transitionIssue": {
      httpMethod: "POST", route: `/projects/${P}/issues/${J}/transitions`, status: 200, result: "issue",
      payload: { path: { projectId: P, issueId: J }, header: ifMatch, body: example("issue-transition") },
    },
    "shared.updateIssue": {
      httpMethod: "PATCH", route: `/projects/${P}/issues/${J}`, status: 200, result: "issue",
      payload: { path: { projectId: P, issueId: J }, header: ifMatch, body: example("issue-update") },
    },
    "shared.addIssueComment": {
      httpMethod: "POST", route: `/projects/${P}/issues/${J}/comments`, status: 201, result: "issue-comment",
      payload: { path: { projectId: P, issueId: J }, header: ifMatch, body: example("issue-comment-create") },
    },
    "shared.ackNotification": {
      httpMethod: "POST", route: `/me/notifications/${J}/read`, status: 200, result: "notification",
      payload: { path: { notificationId: J } },
    },
    "shared.cancelJob": {
      httpMethod: "POST", route: `/projects/${P}/jobs/${J}/cancel`, status: 202, result: "job",
      payload: { path: { projectId: P, jobId: J }, header: ifMatch, body: example("job-cancel") },
    },
    "shared.createProject": {
      httpMethod: "POST", route: "/projects", status: 201, result: "project",
      payload: { body: example("project-create") },
    },
    "shared.updateProject": {
      httpMethod: "PATCH", route: `/projects/${P}`, status: 200, result: "project",
      payload: { path: { projectId: P }, header: ifMatch, body: example("project-update") },
    },
    "shared.archiveProject": {
      httpMethod: "POST", route: `/projects/${P}/archive`, status: 200, result: "project",
      payload: { path: { projectId: P }, header: ifMatch, body: example("archive-command") },
    },
    "shared.cloneProject": {
      httpMethod: "POST", route: `/projects/${P}/clone`, status: 201, result: "project",
      payload: { path: { projectId: P }, header: ifMatch, body: example("project-clone") },
    },
    "shared.createDocument": {
      httpMethod: "POST", route: `/projects/${P}/documents`, status: 201, result: "design-document",
      payload: { path: { projectId: P }, body: example("document-create") },
    },
    "shared.createReference": {
      httpMethod: "POST", route: `/projects/${P}/references`, status: 201, result: "project-reference",
      payload: { path: { projectId: P }, body: example("reference-create") },
    },
    "shared.archiveReference": {
      httpMethod: "POST", route: `/projects/${P}/references/${J}/archive`, status: 200, result: "project-reference",
      payload: { path: { projectId: P, referenceId: J }, header: ifMatch, body: example("archive-command") },
    },
    "shared.saveSettings": {
      httpMethod: "PATCH", route: `/settings/${P}`, status: 200, result: "settings",
      payload: { path: { scopeId: P }, header: ifMatch, body: example("settings-update") },
    },
    "shared.putProviderCredential": {
      httpMethod: "POST", route: "/provider-credentials", status: 201, result: "provider-credential-ref",
      payload: { header: {}, body: example("provider-credential-put") },
    },
    "shared.testConnection": {
      httpMethod: "POST", route: `/settings/${P}/connection-tests`, status: 200, result: "connection-test-result",
      payload: { path: { scopeId: P }, body: example("connection-test-request") },
    },
    "shared.manageMembers": {
      httpMethod: "PATCH", route: `/projects/${P}/members`, status: 200, result: "memberships-result",
      payload: { path: { projectId: P }, header: ifMatch, body: example("membership-update") },
    },
    "shared.publishProjectConfig": {
      httpMethod: "POST", route: `/projects/${P}/config-versions`, status: 201, result: "config-version",
      payload: { path: { projectId: P }, header: ifMatch, body: example("config-publish") },
    },
    "shared.createBasisVersion": {
      httpMethod: "POST", route: `/projects/${P}/basis-versions`, status: 201, result: "basis-version",
      payload: { path: { projectId: P }, body: example("basis-version-create") },
    },
    "shared.approveBasis": {
      httpMethod: "POST", route: `/projects/${P}/basis-versions/${J}/approvals`, status: 201, result: "approval-record",
      payload: { path: { projectId: P, versionId: J }, header: ifMatch, body: example("approval-decision") },
    },
    "shared.approveReference": {
      httpMethod: "POST", route: `/projects/${P}/references/${J}/approvals`, status: 201, result: "approval-record",
      payload: { path: { projectId: P, referenceId: J }, header: ifMatch, body: example("approval-decision") },
    },
    "shared.createDocumentRevision": {
      httpMethod: "POST", route: `/projects/${P}/document-revisions`, status: 201, result: "document-revision",
      payload: { path: { projectId: P }, header: ifMatch, body: example("document-revision-create") },
    },
    "shared.bindModel": {
      httpMethod: "POST", route: `/projects/${P}/models`, status: 201, result: "model-binding",
      payload: { path: { projectId: P }, body: example("model-bind") },
    },
    "shared.startCheck": {
      httpMethod: "POST", route: `/projects/${P}/checks`, status: 202, result: "job",
      payload: { path: { projectId: P }, body: example("check-request") },
    },
    "shared.startQto": {
      httpMethod: "POST", route: `/projects/${P}/qto-runs`, status: 202, result: "job",
      payload: { path: { projectId: P }, body: example("qto-request") },
    },
    "shared.exportQto": {
      httpMethod: "POST", route: `/projects/${P}/qto-runs/${J}/exports`, status: 202, result: "job",
      payload: { path: { projectId: P, runId: J }, body: example("qto-export-request") },
    },
    "shared.calculate": {
      httpMethod: "POST", route: `/projects/${P}/calculations`, status: 201, result: "calculation-run",
      payload: { path: { projectId: P }, body: example("calculate-request") },
    },
    "shared.sendChatMessage": {
      httpMethod: "POST", route: `/projects/${P}/chat/messages`, status: 202, result: "job",
      payload: { path: { projectId: P }, body: example("chat-request") },
    },
    "shared.createViewpoint": {
      httpMethod: "POST", route: `/projects/${P}/viewpoints`, status: 201, result: "viewpoint",
      payload: { path: { projectId: P }, header: {}, body: example("viewpoint-create") },
    },
    "shared.finalizeUpload": {
      httpMethod: "POST", route: `/projects/${P}/uploads/${J}/finalize`, status: 202, result: "uploaded-asset",
      payload: { path: { projectId: P, uploadId: J }, header: {}, body: example("upload-finalize") },
    },
  };
  const withIntent = (method: string, payload: Record<string, unknown>, n: number, intentId: string | null = INTENT, timeoutMs = 1000) =>
    JSON.stringify({
      bridgeVersion: BRIDGE_VERSION,
      requestId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
      rendererSessionId: SESSION,
      method,
      timeoutMs,
      ...(intentId !== null ? { intentId } : {}),
      payload,
    });
  const cancel = { path: { projectId: P, jobId: J }, header: { "If-Match": 'W/"3"' }, body: { reason: "stop" } };
  const jobBody = { jobId: J, state: "CANCEL_REQUESTED", progress: 0.5, correlationId: CORR };
  const send = async (t: { dispatch: (raw: string) => ReturnType<Dispatcher["dispatch"]> }, method: string, payload: Record<string, unknown>, n: number, intentId: string | null = INTENT, timeoutMs?: number) =>
    t.dispatch(withIntent(method, payload, n, intentId, timeoutMs));

  it.each(Object.entries(mutations))("signed in: %s forwards its route, body and only allowed headers once", async (method, spec) => {
    const t = await ready();
    const result = example(spec.result);
    t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify(result), { status: spec.status }));
    expect(await send(t, method, spec.payload, 10)).toMatchObject({ ok: true, statusCode: spec.status, result });
    expect(t.backendFetch).toHaveBeenCalledTimes(1);
    const [url, init] = t.backendFetch.mock.calls[0]!;
    expect(url).toBe(`https://api.example/v2${spec.route}`);
    expect(init.method).toBe(spec.httpMethod);
    expect(init.body).toBe(JSON.stringify(spec.payload.body));
    expect(init.headers).toEqual({
      Authorization: "Bearer AT-secret",
      "Idempotency-Key": EXPECTED_KEY,
      ...(requiresIfMatch(spec.payload) ? ifMatch : {}),
      ...(spec.payload.body !== undefined ? { "Content-Type": "application/json" } : {}),
    });
    expect(await t.send("desktop.bootstrap", {}, 11)).toMatchObject({
      result: { enabledMethods: expect.arrayContaining([method]) },
    });
  });

  it.each(Object.entries(mutations))("%s rejects missing intentId and invalid headers before fetch", async (method, { payload }) => {
    const t = await ready();
    expect(await send(t, method, payload, 10, null)).toMatchObject({ ok: false, error: { code: "VALIDATION_FAILED" } });
    const header = requiresIfMatch(payload) ? ifMatch : {};
    for (const name of ["Idempotency-Key", "idempotency-key", "Authorization", "X-Untrusted"]) {
      expect(await send(t, method, { ...payload, header: { ...header, [name]: "forged" } }, 11)).toMatchObject({
        ok: false, error: { code: "VALIDATION_FAILED" },
      });
    }
    // Every declared If-Match is required; methods without it must reject it.
    const invalid = requiresIfMatch(payload) ? { ...payload, header: {} } : { ...payload, header: ifMatch };
    expect(await send(t, method, invalid, 12)).toMatchObject({ ok: false, error: { code: "VALIDATION_FAILED" } });
    expect(t.backendFetch).not.toHaveBeenCalled();
  });

  it("signed out: mutations are absent from bootstrap and answer 403", async () => {
    const t = setup();
    const boot = await t.send("desktop.bootstrap", {}, 1);
    for (const method of FORWARDED_MUTATIONS) {
      expect(boot).not.toMatchObject({ result: { enabledMethods: expect.arrayContaining([method]) } });
      expect(await send(t, method, {}, 2)).toMatchObject({ ok: false, statusCode: 403, error: { code: "CAPABILITY_NOT_ENABLED" } });
    }
    expect(t.backendFetch).not.toHaveBeenCalled();
  });

  it("cancelJob forwards the derived key, If-Match and body unchanged; 202 is success", async () => {
    const t = await ready();
    t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify(jobBody), { status: 202 }));
    const res = await send(t, "shared.cancelJob", cancel, 10);
    expect(res).toMatchObject({ ok: true, statusCode: 202, result: jobBody });
    expect(t.backendFetch).toHaveBeenCalledTimes(1);
    const [url, init] = t.backendFetch.mock.calls[0]!;
    expect(init.method).toBe("POST");
    expect(url).toBe(`https://api.example/v2/projects/${P}/jobs/${J}/cancel`);
    expect(init.headers["Idempotency-Key"]).toBe(EXPECTED_KEY);
    expect(init.headers["If-Match"]).toBe('W/"3"');
    expect(init.body).toBe(JSON.stringify(cancel.body));
  });

  it("rejects a mutation without intentId, and a renderer-set Idempotency-Key, before fetch", async () => {
    const t = await ready();
    expect(await send(t, "shared.cancelJob", cancel, 10, null)).toMatchObject({ ok: false, error: { code: "VALIDATION_FAILED" } });
    const forged = { ...cancel, header: { ...cancel.header, "Idempotency-Key": "forged" } };
    expect(await send(t, "shared.cancelJob", forged, 11)).toMatchObject({ ok: false, error: { code: "VALIDATION_FAILED" } });
    expect(t.backendFetch).not.toHaveBeenCalled();
  });

  it("resend after a deadline reuses the key; main does not resend; a changed body is 409 without fetch", async () => {
    const t = await ready();
    t.backendFetch.mockImplementationOnce((_u, init) => new Promise((_r, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted")))));
    const first = await send(t, "shared.cancelJob", cancel, 10, INTENT, 100);
    expect(first).toMatchObject({ ok: false, error: { code: "DEADLINE_EXCEEDED", retryable: true } });
    expect(t.backendFetch).toHaveBeenCalledTimes(1);
    t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify(jobBody), { status: 202 }));
    expect(await send(t, "shared.cancelJob", cancel, 11)).toMatchObject({ ok: true });
    expect(t.backendFetch).toHaveBeenCalledTimes(2);
    const [a, b] = t.backendFetch.mock.calls.map((c) => c[1].headers["Idempotency-Key"]);
    expect(a).toBe(b);
    const changed = { ...cancel, body: { reason: "different" } };
    expect(await send(t, "shared.cancelJob", changed, 12)).toMatchObject({ ok: false, statusCode: 409 });
    expect(t.backendFetch).toHaveBeenCalledTimes(2);
  });

  it("createBasisVersion: same intent+body reuses the key, a changed body is 409 without fetch, errors are relayed", async () => {
    const t = await ready();
    const spec = mutations["shared.createBasisVersion"];
    const result = example("basis-version");
    t.backendFetch.mockResolvedValue(new Response(JSON.stringify(result), { status: 201 }));
    expect(await send(t, "shared.createBasisVersion", spec.payload, 10)).toMatchObject({ ok: true });
    t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify(result), { status: 201 }));
    expect(await send(t, "shared.createBasisVersion", spec.payload, 11)).toMatchObject({ ok: true });
    const [a, b] = t.backendFetch.mock.calls.map((c) => c[1].headers["Idempotency-Key"]);
    expect(a).toBe(EXPECTED_KEY);
    expect(b).toBe(a);
    const changed = { ...spec.payload, body: { ...(spec.payload.body as object), effectiveDate: "2026-10-29" } };
    expect(await send(t, "shared.createBasisVersion", changed, 12)).toMatchObject({ ok: false, statusCode: 409 });
    expect(t.backendFetch).toHaveBeenCalledTimes(2);
    for (const [i, status] of [403, 404, 409, 422].entries()) {
      const body = { code: "SOME_CODE", message: "m", correlationId: CORR, retryable: false };
      t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
      expect(await send(t, "shared.createBasisVersion", spec.payload, 20 + i, `00000000-0000-4000-8000-0000000000e${i}`)).toMatchObject({ ok: false, statusCode: status, error: body });
    }
  });

  it("surfaces server 412 and 409 error bodies unmodified", async () => {
    const t = await ready();
    for (const [i, [status, code]] of ([[412, "PRECONDITION_FAILED"], [409, "ISSUE_STATE_CONFLICT"]] as const).entries()) {
      const body = { code, message: "m", correlationId: CORR, retryable: false };
      t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
      expect(await send(t, "shared.cancelJob", cancel, 10 + i, `00000000-0000-4000-8000-0000000000d${i}`)).toMatchObject({
        ok: false,
        statusCode: status,
        error: body,
      });
    }
  });

  it("saveSettings sends PATCH with If-Match and key; without If-Match it is rejected before fetch", async () => {
    const t = await ready();
    const payload = {
      path: { scopeId: P },
      header: { "If-Match": 'W/"7"' },
      body: { scope: "USER", values: [{ key: "k", value: true }], credentialRefs: ["ref-1"] },
    };
    const settings = { scopeId: P, revision: 8, effectiveHash: HASH, values: [{ key: "k", value: true, origin: "USER" }], credentialRefs: ["ref-1"] };
    t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify(settings), { status: 200 }));
    expect(await send(t, "shared.saveSettings", payload, 10)).toMatchObject({ ok: true, result: settings });
    const [url, init] = t.backendFetch.mock.calls[0]!;
    expect(init.method).toBe("PATCH");
    expect(url).toBe(`https://api.example/v2/settings/${P}`);
    expect(init.headers["If-Match"]).toBe('W/"7"');
    expect(init.headers["Idempotency-Key"]).toBeDefined();
    t.backendFetch.mockClear();
    const { header: _h, ...noHeader } = payload;
    expect(await send(t, "shared.saveSettings", noHeader, 11, "00000000-0000-4000-8000-0000000000e1")).toMatchObject({
      ok: false,
      error: { code: "VALIDATION_FAILED" },
    });
    expect(t.backendFetch).not.toHaveBeenCalled();
  });

  it("testConnection sends one POST and returns the connection-test-result body", async () => {
    const t = await ready();
    const result = { testedConfigHash: HASH, state: "READY", checkedAt: "2026-10-18T00:00:00Z", capabilities: [] };
    t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify(result), { status: 200 }));
    const payload = { path: { scopeId: P }, body: { configHash: HASH, profileId: J, kind: "PROVIDER", syntheticOnly: "REQUIRED" } };
    expect(await send(t, "shared.testConnection", payload, 10)).toMatchObject({ ok: true, result });
    expect(t.backendFetch).toHaveBeenCalledTimes(1);
    const [url, init] = t.backendFetch.mock.calls[0]!;
    expect(init.method).toBe("POST");
    expect(url).toBe(`https://api.example/v2/settings/${P}/connection-tests`);
  });

  it.each(["shared.startCheck", "shared.startQto", "shared.exportQto", "shared.sendChatMessage"] as const)(
    "%s: a deadline is retryable DEADLINE_EXCEEDED and main does not resend",
    async (method) => {
      const t = await ready();
      t.backendFetch.mockImplementationOnce((_u, init) => new Promise((_r, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted")))));
      expect(await send(t, method, mutations[method].payload, 10, INTENT, 100)).toMatchObject({
        ok: false,
        error: { code: "DEADLINE_EXCEEDED", retryable: true },
      });
      expect(t.backendFetch).toHaveBeenCalledTimes(1);
    },
  );

  it("shared.startQto with phase P3 disabled is 403 CAPABILITY_NOT_ENABLED without fetch", async () => {
    const t = setup({ enabledPhases: new Set<ReleasePhase>(["P1", "P2"]) });
    await t.send("auth.signIn", {}, 1);
    t.returnFromBrowser();
    await tick();
    const boot = await t.send("desktop.bootstrap", {}, 2);
    expect(boot).not.toMatchObject({ result: { enabledMethods: expect.arrayContaining(["shared.startQto"]) } });
    expect(await send(t, "shared.startQto", mutations["shared.startQto"].payload, 3)).toMatchObject({
      ok: false,
      statusCode: 403,
      error: { code: "CAPABILITY_NOT_ENABLED" },
    });
    expect(t.backendFetch).not.toHaveBeenCalled();
  });

  it.each(["shared.approveChange", "shared.executeChange", "shared.getSourceDownload", "shared.createUploadIntent"])(
    "%s stays disabled when signed in",
    async (method) => {
      const t = await ready();
      const boot = await t.send("desktop.bootstrap", {}, 2);
      expect(boot).not.toMatchObject({ result: { enabledMethods: expect.arrayContaining([method]) } });
      expect(await send(t, method, {}, 3)).toMatchObject({ ok: false, statusCode: 403, error: { code: "CAPABILITY_NOT_ENABLED" } });
      expect(t.backendFetch).not.toHaveBeenCalled();
    },
  );

  describe("shared.getEntitlements", () => {
    const SENTINEL = "SENTINEL-LICENSE-TOKEN-do-not-leak";
    const policy = () => ({ ...(example("entitlement-policy") as Record<string, unknown>), licenseToken: SENTINEL });

    it("strips licenseToken and returns a valid entitlement-summary", async () => {
      const t = await ready();
      t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify(policy()), { status: 200 }));
      const res = await t.send("shared.getEntitlements", {}, 10);
      expect(res).toMatchObject({ ok: true, statusCode: 200 });
      if (!res?.ok) throw new Error("Expected success");
      expect(validate("entitlement-summary", res.result).ok).toBe(true);
      expect(JSON.stringify(res)).not.toContain(SENTINEL);
      expect(res.result).toEqual(example("entitlement-summary"));
      const [url, init] = t.backendFetch.mock.calls[0]!;
      expect(url).toBe("https://api.example/v2/me/entitlements");
      expect(init.method).toBe("GET");
    });

    it("a body failing entitlement-policy is 500 INTERNAL without the sentinel", async () => {
      const t = await ready();
      for (const [i, body] of [{ ...policy(), extra: 1 }, { ...policy(), state: "BOGUS" }, (({ exp: _e, ...rest }: Record<string, unknown>) => rest)(policy())].entries()) {
        t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify(body), { status: 200 }));
        const res = await t.send("shared.getEntitlements", {}, 10 + i);
        expect(res).toMatchObject({ ok: false, statusCode: 500, error: { code: "INTERNAL" } });
        expect(JSON.stringify(res)).not.toContain(SENTINEL);
      }
    });
  });

  describe("settingsScopeIds in bootstrap", () => {
    const SENTINEL = "SENTINEL-LICENSE-TOKEN-do-not-leak";
    const policy = () => ({ ...(example("entitlement-policy") as Record<string, unknown>), licenseToken: SENTINEL });
    const ids = () => (example("entitlement-policy") as { settingsScopeIds: { user: string; tenant: string } }).settingsScopeIds;
    const bootstrap = async (t: Awaited<ReturnType<typeof ready>>, n = 50) => {
      const res = await t.send("desktop.bootstrap", {}, n);
      if (!res?.ok) throw new Error("Expected bootstrap success");
      expect(validate("desktop-bootstrap", res.result).ok).toBe(true);
      expect(JSON.stringify(res)).not.toContain(SENTINEL);
      return res.result as Record<string, unknown>;
    };
    const entitle = (t: Awaited<ReturnType<typeof ready>>, n = 10) => {
      t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify(policy()), { status: 200 }));
      return t.send("shared.getEntitlements", {}, n);
    };

    it("has no ids before getEntitlements, then carries them while signed in", async () => {
      const t = await ready();
      expect("settingsScopeIds" in (await bootstrap(t))).toBe(false);
      const res = await entitle(t);
      expect(JSON.stringify(res)).not.toContain(SENTINEL);
      expect((await bootstrap(t)).settingsScopeIds).toEqual(ids());
    });

    it("drops the ids on sign-out and when the session expires", async () => {
      const t = await ready();
      await entitle(t);
      t.advanceTime(3_600_000);
      expect("settingsScopeIds" in (await bootstrap(t))).toBe(false);
      const out = await t.send("auth.signOut", {}, 51);
      if (!out?.ok) throw new Error("Expected success");
      expect("settingsScopeIds" in (out.result as object)).toBe(false);
      expect("settingsScopeIds" in (await bootstrap(t, 52))).toBe(false);
    });

    it("does not store ids from a response that resolves after sign-out", async () => {
      const t = await ready();
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      t.backendFetch.mockImplementationOnce(async () => {
        await gate;
        return new Response(JSON.stringify(policy()), { status: 200 });
      });
      const pending = t.send("shared.getEntitlements", {}, 10);
      await tick();
      await t.send("auth.signOut", {}, 11);
      release();
      await pending;
      expect("settingsScopeIds" in (await bootstrap(t, 12))).toBe(false);
    });

    it("drops an old reply that resolves after sign-out and a new sign-in; the new generation's reply wins", async () => {
      const t = await ready();
      const stale = { user: "00000000-0000-4000-8000-0000000000c1", tenant: "00000000-0000-4000-8000-0000000000c2" };
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      t.backendFetch.mockImplementationOnce(async () => {
        await gate;
        return new Response(JSON.stringify({ ...policy(), settingsScopeIds: stale }), { status: 200 });
      });
      const pending = t.send("shared.getEntitlements", {}, 10);
      await tick();
      await t.send("auth.signOut", {}, 11);
      await t.send("auth.signIn", {}, 12);
      t.returnFromBrowser();
      await tick();
      release();
      await pending;
      expect("settingsScopeIds" in (await bootstrap(t, 13))).toBe(false);
      await entitle(t, 14);
      expect((await bootstrap(t, 15)).settingsScopeIds).toEqual(ids());
    });

    it("does not let an old reply overwrite ids stored by the new sign-in", async () => {
      const t = await ready();
      const stale = { user: "00000000-0000-4000-8000-0000000000c1", tenant: "00000000-0000-4000-8000-0000000000c2" };
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      t.backendFetch.mockImplementationOnce(async () => {
        await gate;
        return new Response(JSON.stringify({ ...policy(), settingsScopeIds: stale }), { status: 200 });
      });
      const pending = t.send("shared.getEntitlements", {}, 10);
      await tick();
      await t.send("auth.signOut", {}, 11);
      await t.send("auth.signIn", {}, 12);
      t.returnFromBrowser();
      await tick();
      await entitle(t, 13);
      release();
      await pending;
      expect((await bootstrap(t, 14)).settingsScopeIds).toEqual(ids());
    });

    it("does not expose A's ids when A's reply resolves after B signs in", async () => {
      const t = await ready();
      const B = "00000000-0000-4000-8000-0000000000cc";
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      t.backendFetch.mockImplementationOnce(async () => {
        await gate;
        return new Response(JSON.stringify(policy()), { status: 200 });
      });
      const pending = t.send("shared.getEntitlements", {}, 10);
      await tick();
      await t.send("auth.signOut", {}, 11);
      t.nextSubject(B);
      await t.send("auth.signIn", {}, 12);
      t.returnFromBrowser();
      await tick();
      release();
      await pending;
      const b = await bootstrap(t, 13);
      expect(b.userId).toBe(B);
      expect("settingsScopeIds" in b).toBe(false);
    });

    it("stores nothing for an invalid policy body", async () => {
      const t = await ready();
      const bad = { ...policy(), settingsScopeIds: { ...ids(), user: "not-a-uuid" } };
      t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify(bad), { status: 200 }));
      expect(await t.send("shared.getEntitlements", {}, 10)).toMatchObject({ ok: false, statusCode: 500 });
      expect("settingsScopeIds" in (await bootstrap(t))).toBe(false);
    });
  });

  describe("shared.putProviderCredential", () => {
    const KEY_INTENT = "00000000-0000-4000-8000-0000000000d1";
    const credPayload = (apiKey: string) => ({
      header: {},
      body: { providerKind: "anthropic", apiKey },
    });

    it("is not advertised and not forwarded when signed out", async () => {
      const t = setup();
      const boot = await t.send("desktop.bootstrap", {}, 1);
      expect(boot).toMatchObject({ result: { enabledMethods: expect.not.arrayContaining(["shared.putProviderCredential"]) } });
      expect(await send(t, "shared.putProviderCredential", credPayload("sk-x"), 2, KEY_INTENT)).toMatchObject({ ok: false, error: { code: "CAPABILITY_NOT_ENABLED" } });
      expect(t.backendFetch).not.toHaveBeenCalled();
    });

    function withStore(dir: string, logs: string[]) {
      const file = path.join(dir, "intents.json");
      return { file, extra: { createIntentStore: () => new FileIntentStore(file), log: (l: string) => logs.push(l) } };
    }
    async function signedIn(extra: Partial<AppDispatcherDeps>) {
      const t = setup({ extra });
      await t.send("auth.signIn", {}, 1);
      t.returnFromBrowser();
      await tick();
      t.backendFetch.mockClear();
      return t;
    }

    it("forwards POST /provider-credentials and keeps the key and its hashes out of the store and logs", async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "intent-"));
      try {
        const logs: string[] = [];
        const { file, extra } = withStore(dir, logs);
        const t = await signedIn(extra);
        const sentinel = `sk-SENTINEL-${Math.random().toString(36).slice(2)}`;
        const payload = credPayload(sentinel);
        const ref = { credentialRef: "cred-1", providerKind: "anthropic", createdAt: "2026-10-24T00:00:00Z" };
        t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify(ref), { status: 201 }));
        const ok = await send(t, "shared.putProviderCredential", payload, 10, KEY_INTENT);
        expect(ok).toMatchObject({ ok: true, result: ref });
        const [url, init] = t.backendFetch.mock.calls[0]!;
        expect(url).toBe("https://api.example/v2/provider-credentials");
        expect(init.method).toBe("POST");
        expect(init.headers["Idempotency-Key"]).toBeDefined();
        expect(JSON.parse(init.body!).apiKey).toBe(sentinel);

        const errBody = { code: "VALIDATION_FAILED", message: `bad ${sentinel}`, correlationId: CORR, retryable: false };
        for (const [n, status] of [[11, 422], [12, 500]] as const) {
          t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify({ ...errBody, fieldErrors: [{ path: "apiKey", code: "x", message: sentinel }] }), { status }));
          const res = await send(t, "shared.putProviderCredential", credPayload(sentinel), n, `00000000-0000-4000-8000-0000000000${n}`);
          expect(res).toMatchObject({ ok: false, statusCode: status, error: { code: "VALIDATION_FAILED", message: providerCredentialMessages.failed, correlationId: CORR } });
          expect(JSON.stringify(res)).not.toContain(sentinel);
        }

        const stored = readFileSync(file, "utf8");
        const variants = [payload, { ...payload, body: { apiKey: sentinel } }, payload.body, { apiKey: sentinel }, sentinel, { header: payload.header, body: payload.body }];
        const digests = variants.map((v) => bridgeCore.hashPayload(v));
        for (const text of [stored, ...logs]) {
          expect(text).not.toContain(sentinel);
          for (const d of digests) expect(text).not.toContain(d);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("keeps the same Idempotency-Key on retry, conflicts on a different key or a restart", async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "intent-"));
      try {
        const file = path.join(dir, "intents.json");
        let store = new FileIntentStore(file);
        const t = await signedIn({ createIntentStore: () => store });
        const respond = () => new Response(JSON.stringify({ credentialRef: "cred-1", providerKind: "anthropic", createdAt: "2026-10-24T00:00:00Z" }), { status: 201 });
        t.backendFetch.mockImplementation(async () => respond());
        await send(t, "shared.putProviderCredential", credPayload("sk-A"), 10, KEY_INTENT);
        await send(t, "shared.putProviderCredential", credPayload("sk-A"), 11, KEY_INTENT);
        const [a, b] = t.backendFetch.mock.calls.map((c) => c[1].headers["Idempotency-Key"]);
        expect(a).toBeDefined();
        expect(a).toBe(b);
        t.backendFetch.mockClear();
        expect(await send(t, "shared.putProviderCredential", credPayload("sk-B"), 12, KEY_INTENT)).toMatchObject({ ok: false, statusCode: 409, error: { code: "IDEMPOTENCY_CONFLICT" } });
        expect(t.backendFetch).not.toHaveBeenCalled();
        // Simulated restart: a new process has a new random HMAC key.
        await store.close?.();
        store = new FileIntentStore(file);
        const t2 = await signedIn({ createIntentStore: () => store });
        expect(await send(t2, "shared.putProviderCredential", credPayload("sk-A"), 10, KEY_INTENT)).toMatchObject({ ok: false, statusCode: 409, error: { code: "IDEMPOTENCY_CONFLICT" } });
        await store.close?.();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it.each(["shared.saveSettings", "shared.cancelJob"] as const)("leaves payloadHash of %s unchanged", async (method) => {
      const dir = mkdtempSync(path.join(tmpdir(), "intent-"));
      try {
        const file = path.join(dir, "intents.json");
        const store = new FileIntentStore(file);
        const t = await signedIn({ createIntentStore: () => store });
        const payload = mutations[method].payload;
        const expectedHash = bridgeCore.hashPayload(payload);
        t.backendFetch.mockResolvedValueOnce(new Response("{}", { status: 500 }));
        await send(t, method, payload, 10, KEY_INTENT);
        expect(t.backendFetch).toHaveBeenCalledTimes(1);
        await store.close?.();
        expect(readFileSync(file, "utf8")).toContain(expectedHash);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  async function ready() {
    const t = setup();
    await t.send("auth.signIn", {}, 1);
    t.returnFromBrowser();
    await tick();
    t.backendFetch.mockClear();
    return t;
  }
});

describe("desktop.bootstrap agentState", () => {
  it.each(["STARTING", "READY", "OFFLINE", "INCOMPATIBLE"] as const)("reports the injected %s signed out and signed in", async (state) => {
    const t = setup({ extra: { agentState: () => state } });
    const out = await t.send("desktop.bootstrap", {}, 1);
    expect(out).toMatchObject({ ok: true, result: { authState: "SIGNED_OUT", agentState: state } });
    await t.send("auth.signIn", {}, 2);
    t.returnFromBrowser();
    await tick();
    const inn = await t.send("desktop.bootstrap", {}, 3);
    expect(inn).toMatchObject({ ok: true, result: { authState: "SIGNED_IN", agentState: state } });
    await t.send("auth.signOut", {}, 4);
    const afterLogout = await t.send("desktop.bootstrap", {}, 5);
    expect(afterLogout).toMatchObject({ ok: true, result: { authState: "SIGNED_OUT", agentState: state } });
    for (const boot of [out, inn, afterLogout]) {
      if (!boot?.ok) throw new Error("Expected bootstrap success");
      expect(validate("desktop-bootstrap", boot.result).ok).toBe(true);
    }
  });

  it("defaults to OFFLINE without a getter", async () => {
    const t = setup();
    expect(await t.send("desktop.bootstrap", {}, 1)).toMatchObject({ result: { agentState: "OFFLINE" } });
  });
});

describe("desktop.bootstrap agentBuildHash", () => {
  const HASH = "ab".repeat(32);

  it("carries the hash when READY on bootstrap, signIn and signOut, and validates", async () => {
    const t = setup({ extra: { agentState: () => "READY", agentBuildHash: () => HASH } });
    const results = [
      await t.send("desktop.bootstrap", {}, 1),
      await t.send("auth.signIn", {}, 2),
      await t.send("auth.signOut", {}, 3),
    ];
    for (const r of results) {
      if (!r?.ok) throw new Error("Expected success");
      expect(r.result).toMatchObject({ agentBuildHash: HASH });
      expect(validate("desktop-bootstrap", r.result).ok).toBe(true);
    }
  });

  it.each(["STARTING", "OFFLINE", "INCOMPATIBLE"] as const)("is null for %s even with a verified hash", async (state) => {
    const t = setup({ extra: { agentState: () => state, agentBuildHash: () => HASH } });
    const r = await t.send("desktop.bootstrap", {}, 1);
    if (!r?.ok) throw new Error("Expected success");
    expect(r.result).toMatchObject({ agentBuildHash: null });
    expect(validate("desktop-bootstrap", r.result).ok).toBe(true);
  });

  it("is null once the hash getter resets after the link closes, and without the dep", async () => {
    let hash: string | null = HASH;
    const t = setup({ extra: { agentState: () => "READY", agentBuildHash: () => hash } });
    expect(await t.send("desktop.bootstrap", {}, 1)).toMatchObject({ result: { agentBuildHash: HASH } });
    hash = null;
    expect(await t.send("desktop.bootstrap", {}, 2)).toMatchObject({ result: { agentBuildHash: null } });
    const bare = setup({ extra: { agentState: () => "READY" } });
    expect(await bare.send("desktop.bootstrap", {}, 1)).toMatchObject({ result: { agentBuildHash: null } });
  });

  it("never logs the hash", async () => {
    const lines: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation((...a) => void lines.push(a.join(" ")));
    try {
      const t = setup({ extra: { agentState: () => "READY", agentBuildHash: () => HASH, log: (l: string) => lines.push(l) } });
      await t.send("desktop.bootstrap", {}, 1);
      await t.send("auth.signIn", {}, 2);
      expect(lines.some((l) => l.includes(HASH))).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("shared.revokeDevice", () => {
  const OWN = "00000000-0000-4000-8000-0000000000d1";
  const OTHER = "00000000-0000-4000-8000-0000000000d2";
  const INTENT = "00000000-0000-4000-8000-0000000000e1";
  const KEYS = ["mach-bim/device-id", "mach-bim/device-credential", "mach-bim/device-credential-meta"];
  const deviceBody = () =>
    JSON.parse(readFileSync(new URL("../../../../docs/prd/contracts/examples/device.json", import.meta.url), "utf8")) as Record<string, unknown>;
  const errorBody = (code: string) => JSON.stringify({ code, message: "m", correlationId: "00000000-0000-4000-8000-0000000000f1", retryable: false });

  async function ready(hook: () => Promise<"OK" | "CLEANUP_FAILED"> = async () => "OK") {
    const deviceVault = new InMemoryCredentialVault();
    for (const k of KEYS) await deviceVault.set(k, k === KEYS[0] ? OWN : "x");
    const logs: string[] = [];
    const onThisDeviceRevoked = vi.fn(hook);
    const t = setup({ extra: { device: { vault: deviceVault, onThisDeviceRevoked }, log: (l) => logs.push(l) } });
    await t.send("auth.signIn", {}, 1);
    t.returnFromBrowser();
    await tick();
    t.backendFetch.mockClear();
    const revoke = (deviceId: string, n = 10, intentId = INTENT) =>
      t.dispatch(
        JSON.stringify({
          bridgeVersion: BRIDGE_VERSION,
          requestId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
          rendererSessionId: SESSION,
          method: "shared.revokeDevice",
          timeoutMs: 1000,
          intentId,
          payload: { path: { deviceId }, header: {} },
        }),
      );
    return { ...t, deviceVault, onThisDeviceRevoked, logs, revoke };
  }

  it("is enabled only signed in with the device dep", async () => {
    const out = setup({ extra: { device: { vault: new InMemoryCredentialVault(), onThisDeviceRevoked: async () => "OK" as const } } });
    expect(await out.send("shared.revokeDevice", {}, 2)).toMatchObject({ ok: false, error: { code: "CAPABILITY_NOT_ENABLED" } });
    const t = await ready();
    expect(await t.send("desktop.bootstrap", {}, 2)).toMatchObject({ result: { enabledMethods: expect.arrayContaining(["shared.revokeDevice"]) } });
    const bare = setup();
    await bare.send("auth.signIn", {}, 1);
    bare.returnFromBrowser();
    await tick();
    expect(await bare.send("shared.revokeDevice", {}, 3)).toMatchObject({ ok: false, error: { code: "CAPABILITY_NOT_ENABLED" } });
  });

  it("forwards with bearer and derived Idempotency-Key; cleans up before returning for this device", async () => {
    const t = await ready(async () => {
      expect(await t.deviceVault.get(KEYS[0]!)).toBe(OWN);
      return "OK";
    });
    t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify({ ...deviceBody(), deviceId: OWN, status: "REVOKED" }), { status: 200 }));
    const res = await t.revoke(OWN);
    expect(res).toMatchObject({ ok: true, statusCode: 200 });
    const [url, init] = t.backendFetch.mock.calls[0]!;
    expect(url).toBe(`https://api.example/v2/devices/${OWN}/revocations`);
    expect(init.method).toBe("POST");
    expect(init.headers["Authorization"]).toBe("Bearer AT-secret");
    expect(init.headers["Idempotency-Key"]).toMatch(/\S/);
    expect(t.onThisDeviceRevoked).toHaveBeenCalledOnce();
  });

  it("rejects the same intentId with a different deviceId as 409", async () => {
    const t = await ready();
    t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify({ ...deviceBody(), deviceId: OTHER }), { status: 200 }));
    await t.revoke(OTHER, 10);
    expect(await t.revoke(OWN, 11)).toMatchObject({ ok: false, statusCode: 409 });
    expect(t.backendFetch).toHaveBeenCalledTimes(1);
    expect(t.onThisDeviceRevoked).not.toHaveBeenCalled();
  });

  it("does not clean up for another device", async () => {
    const t = await ready();
    t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify({ ...deviceBody(), deviceId: OTHER }), { status: 200 }));
    expect(await t.revoke(OTHER)).toMatchObject({ ok: true });
    expect(t.onThisDeviceRevoked).not.toHaveBeenCalled();
  });

  it("never matches when the vault has no device id", async () => {
    const t = await ready();
    await t.deviceVault.delete(KEYS[0]!);
    t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify({ ...deviceBody(), deviceId: OWN }), { status: 200 }));
    expect(await t.revoke(OWN)).toMatchObject({ ok: true });
    expect(t.onThisDeviceRevoked).not.toHaveBeenCalled();
  });

  it.each([403, 404, 409])("a %s for this device does not clean up", async (status) => {
    const t = await ready();
    t.backendFetch.mockResolvedValueOnce(new Response(errorBody("FORBIDDEN"), { status }));
    expect(await t.revoke(OWN)).toMatchObject({ ok: false, statusCode: status });
    expect(t.onThisDeviceRevoked).not.toHaveBeenCalled();
  });

  it("a network error does not clean up", async () => {
    const t = await ready();
    t.backendFetch.mockRejectedValueOnce(new Error("down"));
    expect(await t.revoke(OWN)).toMatchObject({ ok: false });
    expect(t.onThisDeviceRevoked).not.toHaveBeenCalled();
  });

  it("a throwing cleanup still returns the success frame and logs CLEANUP_FAILED", async () => {
    const t = await ready(async () => {
      throw new Error("secret-detail");
    });
    t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify({ ...deviceBody(), deviceId: OWN }), { status: 200 }));
    expect(await t.revoke(OWN)).toMatchObject({ ok: true, statusCode: 200 });
    expect(t.logs).toEqual(["device.revoke CLEANUP_FAILED"]);
  });

  it("a CLEANUP_FAILED result logs and keeps the success frame", async () => {
    const t = await ready(async () => "CLEANUP_FAILED");
    t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify({ ...deviceBody(), deviceId: OWN }), { status: 200 }));
    expect(await t.revoke(OWN)).toMatchObject({ ok: true, statusCode: 200 });
    expect(t.logs).toEqual(["device.revoke CLEANUP_FAILED"]);
  });

  describe("with the real enrollment manager and sync", () => {
    async function wired(clearResult: "OK" | "FAILED" | "UNSUPPORTED", vaultDeleteThrows = false) {
      const deviceVault = new InMemoryCredentialVault();
      for (const k of KEYS) await deviceVault.set(k, k === KEYS[0] ? OWN : "x");
      const channel = { set: vi.fn(async () => "OK" as const), clear: vi.fn(async () => clearResult) };
      const syncLogs: string[] = [];
      const sync: { v?: ReturnType<typeof createDeviceAgentSync> } = {};
      const enrollment = createDeviceEnrollment({
        vault: deviceVault,
        backend: { enroll: vi.fn(), rotate: vi.fn() } as never,
        getAccessToken: () => "AT",
        clock: { now: () => 0 },
        os: { hostname: () => "h", release: () => "r" },
        agentBuildHash: () => "a".repeat(64),
        handOff: { set: async () => undefined, clear: async () => (await sync.v?.handOff.clear()) ?? "OK" },
        log: (l) => syncLogs.push(l),
      });
      sync.v = createDeviceAgentSync({
        enrollment,
        isSignedIn: () => false,
        clock: { setTimeout: () => 0, clearTimeout: () => undefined, now: () => 0 },
        log: (l) => syncLogs.push(l),
      });
      sync.v.agentReady(channel);
      if (vaultDeleteThrows) {
        deviceVault.delete = async () => {
          throw new Error("boom");
        };
      }
      const t = await ready(() => sync.v!.revokedLocally());
      return { ...t, channel, deviceVault: t.deviceVault, realVault: deviceVault, sync: sync.v };
    }

    it("FAILED clear logs CLEANUP_FAILED and keeps the success frame", async () => {
      const t = await wired("FAILED");
      t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify({ ...deviceBody(), deviceId: OWN }), { status: 200 }));
      const res = await t.revoke(OWN);
      expect(res).toMatchObject({ ok: true, statusCode: 200 });
      expect(t.channel.clear).toHaveBeenCalledOnce();
      expect(t.logs).toEqual(["device.revoke CLEANUP_FAILED"]);
    });

    it("UNSUPPORTED clear logs nothing", async () => {
      const t = await wired("UNSUPPORTED");
      t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify({ ...deviceBody(), deviceId: OWN }), { status: 200 }));
      expect(await t.revoke(OWN)).toMatchObject({ ok: true });
      expect(t.channel.clear).toHaveBeenCalledOnce();
      expect(t.logs).toEqual([]);
    });

    it("a throwing vault delete still clears the channel, logs and keeps the frame", async () => {
      const t = await wired("OK", true);
      t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify({ ...deviceBody(), deviceId: OWN }), { status: 200 }));
      expect(await t.revoke(OWN)).toMatchObject({ ok: true, statusCode: 200 });
      expect(t.channel.clear).toHaveBeenCalledOnce();
      expect(t.logs).toEqual(["device.revoke CLEANUP_FAILED"]);
    });

    it("another device id triggers no cleanup", async () => {
      const t = await wired("OK");
      t.backendFetch.mockResolvedValueOnce(new Response(JSON.stringify({ ...deviceBody(), deviceId: OTHER }), { status: 200 }));
      expect(await t.revoke(OTHER)).toMatchObject({ ok: true });
      expect(t.channel.clear).not.toHaveBeenCalled();
    });
  });

  it.each(["shared.enrollDevice", "shared.rotateDeviceCredential"])("%s stays disabled", async (method) => {
    const t = await ready();
    expect(await t.send(method, {}, 20)).toMatchObject({ ok: false, error: { code: "CAPABILITY_NOT_ENABLED" } });
  });
});

describe("local.* forwarding through the app dispatcher", () => {
  const INTENT = "00000000-0000-4000-8000-0000000000f1";
  const PROJECT = "00000000-0000-4000-8000-000000000101";
  const NONCE = "SENTINEL-NONCE-0123456789";
  const HS_BODY = {
    workerBuildHash: "d".repeat(64),
    expectedAdapterBuildHash: "e".repeat(64),
    adapterContractVersion: "2.1",
    nonce: NONCE,
    projectId: PROJECT,
  };
  const RESULT = {
    contractVersion: "2.1",
    deviceId: "00000000-0000-4000-8000-000000000011",
    state: "NO_REVIT",
    contexts: [],
    capabilities: [],
    checkedAt: "2026-10-14T10:00:00Z",
    workerBuildHash: "d".repeat(64),
    expectedAdapterBuildHash: "e".repeat(64),
    adapterBuildHash: null,
    adapterContractVersion: "2.1",
    processId: null,
  };
  const commandFrame = (method: string, payload: Record<string, unknown>, n: number) =>
    JSON.stringify({
      bridgeVersion: BRIDGE_VERSION,
      requestId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
      rendererSessionId: SESSION,
      method,
      timeoutMs: 1000,
      intentId: INTENT,
      payload,
    });
  const harness = () => {
    const request = vi.fn(async (_m: string, _p: object): Promise<LocalRequestOutcome> => ({ kind: "OK", result: RESULT }));
    const logs: string[] = [];
    const t = setup({
      extra: { local: { agentState: () => "READY", channel: () => ({ request }) }, log: (l) => logs.push(l) },
    });
    return { t, request, logs };
  };
  const handshakePayload = { body: HS_BODY };
  const contextPayload = { path: { projectId: PROJECT }, body: { projectId: PROJECT } };

  it.each([
    ["local.localHandshake", handshakePayload],
    ["local.localContext", contextPayload],
  ] as const)("%s answers CAPABILITY_NOT_ENABLED signed out", async (method, payload) => {
    const { t, request } = harness();
    expect(await t.dispatch(commandFrame(method, payload, 5))).toMatchObject({ ok: false, statusCode: 403, error: { code: "CAPABILITY_NOT_ENABLED" } });
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    ["local.localHandshake", handshakePayload, HS_BODY],
    ["local.localContext", contextPayload, { projectId: PROJECT }],
  ] as const)("%s signed in reaches the agent with the body and returns a valid desktop-result", async (method, payload, body) => {
    const { t, request, logs } = harness();
    await t.send("auth.signIn", {}, 1);
    t.returnFromBrowser();
    await tick();
    const res = await t.dispatch(commandFrame(method, payload, 5));
    expect(res).toMatchObject({ ok: true, statusCode: 200, result: RESULT });
    expect(validate("desktop-result", res)).toEqual({ ok: true });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(method, body);
    expect(logs).toContain(`local.forward ${method} OK`);
    const joined = logs.join("\n");
    for (const secret of [NONCE, HS_BODY.workerBuildHash, HS_BODY.expectedAdapterBuildHash, PROJECT]) expect(joined).not.toContain(secret);
  });

  describe("project bindings push", () => {
    // Each mutation-path call needs its own intent.
    const intentFrame = (method: string, payload: Record<string, unknown>, n: number) =>
      commandFrame(method, payload, n).replace(INTENT, `00000000-0000-4000-8000-${String(n).padStart(12, "1")}`);
    const DOC = "SENTINEL-DOCUMENT-KEY";
    const BID = "00000000-0000-4000-8000-0000000000b1";
    const modelBind = JSON.parse(readFileSync(new URL("../../../../docs/prd/contracts/examples/model-bind.json", import.meta.url), "utf8"));
    const binding = JSON.parse(readFileSync(new URL("../../../../docs/prd/contracts/examples/model-binding.json", import.meta.url), "utf8"));
    const listing = () =>
      new Response(
        JSON.stringify({
          items: [{ id: BID, projectId: PROJECT, documentKey: DOC, identityKind: "STANDALONE", displayName: "x", state: "UNBOUND", revision: 1 }],
          nextCursor: null,
        }),
        { status: 200 },
      );
    const bindingsHarness = async () => {
      const request = vi.fn(async (_m: string, _p: object) => ({ kind: "OK" as const, result: RESULT }));
      const setProjectBindings = vi.fn(async (_p: object) => "OK" as const);
      const logs: string[] = [];
      const t = setup({
        extra: {
          local: { agentState: () => "READY", channel: () => ({ request }), bindings: () => ({ setProjectBindings }) },
          log: (l) => logs.push(l),
        },
      });
      t.backendFetch.mockImplementation(async (_url, init) => (init.method === "GET" ? listing() : new Response(JSON.stringify({ ...binding, projectId: PROJECT }), { status: 201 })));
      await t.send("auth.signIn", {}, 1);
      t.returnFromBrowser();
      await tick();
      const listings = () => t.backendFetch.mock.calls.filter(([, init]) => init.method === "GET").length;
      return { t, request, setProjectBindings, logs, listings };
    };

    it("pushes the mapped bindings before forwarding and caches the listing", async () => {
      const { t, request, setProjectBindings, listings, logs } = await bindingsHarness();
      expect(await t.dispatch(intentFrame("local.localHandshake", handshakePayload, 5))).toMatchObject({ ok: true });
      expect(setProjectBindings).toHaveBeenCalledWith({
        projectId: PROJECT,
        bindings: [{ bindingId: BID, identityKind: "STANDALONE", documentKey: DOC }],
      });
      expect(setProjectBindings.mock.invocationCallOrder[0]!).toBeLessThan(request.mock.invocationCallOrder[0]!);
      await t.dispatch(intentFrame("local.localContext", contextPayload, 6));
      expect(setProjectBindings).toHaveBeenCalledTimes(2);
      expect(listings()).toBe(1);
      expect(logs.join("\n")).not.toContain(DOC);
      expect(logs.join("\n")).not.toContain(BID);
    });

    it("a successful bindModel invalidates the project; a failed one does not", async () => {
      const { t, listings } = await bindingsHarness();
      const bind = { path: { projectId: PROJECT }, body: modelBind };
      await t.dispatch(intentFrame("local.localHandshake", handshakePayload, 5));
      expect(listings()).toBe(1);
      const failBind = t.backendFetch.getMockImplementation()!;
      t.backendFetch.mockResolvedValueOnce(
        new Response(JSON.stringify({ code: "CONFLICT", message: "m", retryable: false }), { status: 409 }),
      );
      expect(await t.dispatch(intentFrame("shared.bindModel", bind, 6))).toMatchObject({ ok: false });
      await t.dispatch(intentFrame("local.localHandshake", handshakePayload, 7));
      expect(listings()).toBe(1);
      t.backendFetch.mockImplementation(failBind);
      expect(await t.dispatch(intentFrame("shared.bindModel", bind, 8))).toMatchObject({ ok: true });
      await t.dispatch(intentFrame("local.localHandshake", handshakePayload, 9));
      expect(listings()).toBe(2);
    });

    it.each([false, true])("auth.signOut clears the cache even when vault cleanup fails: %s", async (vaultFails) => {
      const { t, listings } = await bindingsHarness();
      await t.dispatch(intentFrame("local.localHandshake", handshakePayload, 5));
      if (vaultFails) vi.spyOn(t.vault, "delete").mockRejectedValueOnce(new Error("vault unavailable"));
      expect(await t.send("auth.signOut", {}, 6)).toMatchObject({ ok: !vaultFails });
      expect(t.controller.authState()).toBe("SIGNED_OUT");
      await t.send("auth.signIn", {}, 7);
      t.returnFromBrowser();
      await tick();
      await t.dispatch(intentFrame("local.localHandshake", handshakePayload, 8));
      expect(listings()).toBe(2);
    });
  });

  it("local.listOpenDocuments is enabled only when signed in", async () => {
    const { t } = harness();
    const method = "local.listOpenDocuments";
    expect(await t.send("desktop.bootstrap", {}, 1)).not.toMatchObject({ result: { enabledMethods: expect.arrayContaining([method]) } });
    await t.send("auth.signIn", {}, 2);
    t.returnFromBrowser();
    await tick();
    expect(await t.send("desktop.bootstrap", {}, 3)).toMatchObject({ result: { enabledMethods: expect.arrayContaining([method]) } });
  });

  describe("snapshot methods", () => {
    const SNAP = "00000000-0000-4000-8000-000000000303";
    const CURSOR = "SENTINEL-CURSOR";
    const START_BODY = JSON.parse(readFileSync(new URL("../../../../docs/prd/contracts/examples/snapshot-request.json", import.meta.url), "utf8"));
    const PAGE = JSON.parse(readFileSync(new URL("../../../../docs/prd/contracts/examples/snapshot-page.json", import.meta.url), "utf8"));
    const signedIn = async () => {
      const request = vi.fn(async (_m: string, _p: object): Promise<LocalRequestOutcome> => ({ kind: "OK", result: PAGE }));
      const logs: string[] = [];
      const t = setup({ extra: { local: { agentState: () => "READY", channel: () => ({ request }) }, log: (l) => logs.push(l) } });
      await t.send("auth.signIn", {}, 1);
      t.returnFromBrowser();
      await tick();
      return { t, request, logs };
    };

    it.each([
      ["local.startSnapshot", { path: { projectId: PROJECT }, body: START_BODY }],
      ["local.getSnapshotPage", { path: { projectId: PROJECT, snapshotId: SNAP } }],
    ] as const)("%s answers CAPABILITY_NOT_ENABLED signed out", async (method, payload) => {
      const { t, request } = harness();
      expect(await t.dispatch(commandFrame(method, payload, 5))).toMatchObject({ ok: false, statusCode: 403, error: { code: "CAPABILITY_NOT_ENABLED" } });
      expect(request).not.toHaveBeenCalled();
    });

    it("local.startSnapshot signed in reaches the agent with the main-derived Idempotency-Key", async () => {
      const { t, request, logs } = await signedIn();
      const res = await t.dispatch(commandFrame("local.startSnapshot", { path: { projectId: PROJECT }, body: START_BODY }, 5));
      expect(res).toMatchObject({ ok: true, statusCode: 200, result: PAGE });
      expect(request).toHaveBeenCalledTimes(1);
      const [method, sent] = request.mock.calls[0]!;
      expect(method).toBe("local.startSnapshot");
      expect(sent).toEqual({ path: { projectId: PROJECT }, header: { "Idempotency-Key": expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/) }, body: START_BODY });
      expect(logs).toContain("local.forward local.startSnapshot OK");
      expect(logs.join("\n")).not.toContain(START_BODY.expectedContext.documentKey);
    });

    describe("viewpoint capture", () => {
      const VP = "00000000-0000-4000-8000-0000000000d1";
      const CAPTURE_BODY = JSON.parse(readFileSync(new URL("../../../../docs/prd/contracts/examples/capture-request.json", import.meta.url), "utf8"));
      const VIEWPOINT = JSON.parse(readFileSync(new URL("../../../../docs/prd/contracts/examples/viewpoint.json", import.meta.url), "utf8"));

      it.each([
        ["local.captureViewpoint", { path: { projectId: PROJECT }, body: CAPTURE_BODY }],
        ["local.getViewpointImage", { path: { projectId: PROJECT, viewpointId: VP } }],
      ] as const)("%s answers CAPABILITY_NOT_ENABLED signed out", async (method, payload) => {
        const { t, request } = harness();
        expect(await t.dispatch(commandFrame(method, payload, 5))).toMatchObject({ ok: false, statusCode: 403, error: { code: "CAPABILITY_NOT_ENABLED" } });
        expect(request).not.toHaveBeenCalled();
      });

      it("local.captureViewpoint signed in reaches the agent with a main-derived key, stable per intentId", async () => {
        const { t, request } = await signedIn();
        request.mockImplementation(async () => ({ kind: "OK" as const, result: VIEWPOINT }));
        const payload = { path: { projectId: PROJECT }, body: CAPTURE_BODY };
        const a = await t.dispatch(commandFrame("local.captureViewpoint", payload, 5));
        expect(a).toMatchObject({ ok: true, statusCode: 200, result: VIEWPOINT });
        const [method, sent] = request.mock.calls[0]!;
        expect(method).toBe("local.captureViewpoint");
        const key = (sent as { header: { "Idempotency-Key": string } }).header["Idempotency-Key"];
        expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
        expect(sent).toEqual({ path: { projectId: PROJECT }, header: { "Idempotency-Key": key }, body: CAPTURE_BODY });
        await t.dispatch(commandFrame("local.captureViewpoint", payload, 5));
        const again = request.mock.calls[1]![1] as { header: { "Idempotency-Key": string } };
        expect(again.header["Idempotency-Key"]).toBe(key);
      });

      it("local.getViewpointImage signed in is served by main from agent chunks", async () => {
        const png = Buffer.from("PNGDATA-0123456789");
        const { createHash } = await import("node:crypto");
        const sha256 = createHash("sha256").update(png).digest("hex");
        const request = vi.fn(async (_m: string, _p: object) => ({
          kind: "OK" as const,
          result: { viewpointId: VP, sha256, byteLength: png.length, offset: 0, dataBase64: png.toString("base64"), nextOffset: null },
        }));
        const images = new ViewpointImageAssets();
        const t = setup({ extra: { local: { agentState: () => "READY", channel: () => ({ request }), images } } });
        await t.send("auth.signIn", {}, 1);
        t.returnFromBrowser();
        await tick();
        const res = await t.dispatch(commandFrame("local.getViewpointImage", { path: { projectId: PROJECT, viewpointId: VP } }, 5));
        expect(res).toMatchObject({ ok: true, statusCode: 200, result: { viewpointId: VP, sha256, byteLength: png.length } });
        const url = (res as { result: { imageUrl: string } }).result.imageUrl;
        expect(Buffer.from(images.get(url.split("/").pop()!)!)).toEqual(png);
        expect(request).toHaveBeenCalledWith("agent.readViewpointImage", { projectId: PROJECT, viewpointId: VP, offset: 0 });
      });
    });

    describe("viewpoint focus", () => {
      const FOCUS_BODY = JSON.parse(readFileSync(new URL("../../../../docs/prd/contracts/examples/focus-request.json", import.meta.url), "utf8"));
      const RESULT = JSON.parse(readFileSync(new URL("../../../../docs/prd/contracts/examples/focus-result.json", import.meta.url), "utf8"));
      const payload = { path: { projectId: PROJECT }, body: FOCUS_BODY };

      it("answers CAPABILITY_NOT_ENABLED signed out", async () => {
        const { t, request } = harness();
        expect(await t.dispatch(commandFrame("local.focusViewpoint", payload, 5))).toMatchObject({ ok: false, statusCode: 403, error: { code: "CAPABILITY_NOT_ENABLED" } });
        expect(request).not.toHaveBeenCalled();
      });

      it("signed in forwards with a main-derived key, stable per intentId", async () => {
        const { t, request } = await signedIn();
        request.mockImplementation(async () => ({ kind: "OK" as const, result: RESULT }));
        expect(await t.dispatch(commandFrame("local.focusViewpoint", payload, 5))).toMatchObject({ ok: true, statusCode: 200, result: RESULT });
        const [method, sent] = request.mock.calls[0]!;
        expect(method).toBe("local.focusViewpoint");
        const key = (sent as { header: { "Idempotency-Key": string } }).header["Idempotency-Key"];
        expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
        expect(sent).toEqual({ path: { projectId: PROJECT }, header: { "Idempotency-Key": key }, body: FOCUS_BODY });
        await t.dispatch(commandFrame("local.focusViewpoint", payload, 5));
        expect((request.mock.calls[1]![1] as { header: { "Idempotency-Key": string } }).header["Idempotency-Key"]).toBe(key);
      });

      it("rejects the same intentId with a different body before the agent call", async () => {
        const { t, request } = await signedIn();
        request.mockImplementation(async () => ({ kind: "OK" as const, result: RESULT }));
        await t.dispatch(commandFrame("local.focusViewpoint", payload, 5));
        const other = { path: { projectId: PROJECT }, body: { ...FOCUS_BODY, viewpointId: "00000000-0000-4000-8000-0000000000ee" } };
        const res = await t.dispatch(commandFrame("local.focusViewpoint", other, 5));
        expect(res).toMatchObject({ ok: false, statusCode: 409 });
        expect(request).toHaveBeenCalledTimes(1);
      });

      it("rejects a renderer-supplied Idempotency-Key before the agent call", async () => {
        const { t, request } = await signedIn();
        const forged = { ...payload, header: { "Idempotency-Key": "00000000-0000-4000-8000-0000000000ee" } };
        expect(await t.dispatch(commandFrame("local.focusViewpoint", forged, 5))).toMatchObject({ ok: false, statusCode: 400, error: { code: "VALIDATION_FAILED" } });
        expect(request).not.toHaveBeenCalled();
      });

      it("preserves the focus link deadline error for the renderer", async () => {
        const { t, request } = await signedIn();
        request.mockImplementationOnce(async () => ({ kind: "AGENT_ERROR" as const, code: "DEADLINE_EXCEEDED" }));
        expect(await t.dispatch(commandFrame("local.focusViewpoint", payload, 5))).toMatchObject({ ok: false, statusCode: 504, error: { code: "DEADLINE_EXCEEDED", retryable: true } });
      });

      it("passes an agent error code through", async () => {
        const { t, request } = await signedIn();
        request.mockImplementationOnce(async () => ({ kind: "AGENT_ERROR" as const, code: "FOCUS_FAILED" }));
        expect(await t.dispatch(commandFrame("local.focusViewpoint", payload, 5))).toMatchObject({ ok: false, statusCode: 409, error: { code: "FOCUS_FAILED" } });
      });
    });

    it("local.getSnapshotPage signed in reaches the agent with the cursor", async () => {
      const { t, request, logs } = await signedIn();
      const payload = { path: { projectId: PROJECT, snapshotId: SNAP }, query: { cursor: CURSOR } };
      expect(await t.dispatch(commandFrame("local.getSnapshotPage", payload, 5))).toMatchObject({ ok: true, statusCode: 200, result: PAGE });
      expect(request).toHaveBeenCalledWith("local.getSnapshotPage", payload);
      expect(logs).toContain("local.forward local.getSnapshotPage OK");
      expect(logs.join("\n")).not.toContain(CURSOR);
    });
  });
});
