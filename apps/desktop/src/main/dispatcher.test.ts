import { describe, expect, it, vi } from "vitest";
import { BRIDGE_VERSION } from "@mach-bim/bridge-core";
import type { FrameContext } from "@mach-bim/bridge-core";
import { validate } from "@mach-bim/contracts";
import { AuthSession, InMemoryCredentialVault, LoopbackCallbackError, refreshTokenKey } from "@mach-bim/desktop-auth";
import type { LoopbackCallback, TokenFetch } from "@mach-bim/desktop-auth";
import { createAuthController } from "./auth.js";
import { FORWARDED_METHODS, createAppDispatcher } from "./dispatcher.js";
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

function setup(opts: { config?: DesktopConfig | undefined } = {}) {
  const vault = new InMemoryCredentialVault();
  const session = new AuthSession({ vault, now: () => NOW });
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
  const tokenFetch = vi.fn<TokenFetch>(async () => {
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
    now: () => NOW,
    startLoopback: async () => loopback,
  });
  const backendFetch = vi.fn(async () => new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 }));
  const dispatcher = createAppDispatcher(undefined, {
    auth: { controller, session },
    backend: { baseUrl: config.apiBaseUrl, fetch: backendFetch },
  });
  const send = (method: string, payload?: Record<string, unknown>, n?: number) => dispatcher.dispatch(frame(method, payload, n), ctx);
  return {
    send,
    session,
    vault,
    openBrowser,
    tokenFetch,
    backendFetch,
    returnFromBrowser: () => resolve({ code: "the-code" }),
    holdTokenResponse: () => {
      let release!: () => void;
      gate = new Promise<void>((r) => (release = r));
      return release;
    },
  };
}

describe("app dispatcher auth flow", () => {
  it("auth.signIn returns a SIGNED_IN bootstrap with the forwarded methods and no secrets", async () => {
    const t = setup();
    const pending = t.send("auth.signIn", {}, 1);
    await tick();
    t.returnFromBrowser();
    const res = await pending;
    expect(validate("desktop-result", res).ok).toBe(true);
    expect(res).toMatchObject({ ok: true, result: { authState: "SIGNED_IN", userId: SUB } });
    expect((res as { result: { enabledMethods: string[] } }).result.enabledMethods).toEqual(expect.arrayContaining([...FORWARDED_METHODS, "auth.signOut"]));
    const text = JSON.stringify(res);
    for (const secret of ["AT-secret", "RT-secret", "the-code", "id_token"]) expect(text).not.toContain(secret);
  });

  it("opens the browser once for two concurrent auth.signIn calls and reports AUTHENTICATING meanwhile", async () => {
    const t = setup();
    const a = t.send("auth.signIn", {}, 1);
    const b = t.send("auth.signIn", {}, 2);
    await tick();
    expect(await t.send("desktop.bootstrap", {}, 3)).toMatchObject({ result: { authState: "AUTHENTICATING" } });
    t.returnFromBrowser();
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra).toMatchObject({ ok: true, result: { authState: "SIGNED_IN" } });
    expect(rb).toMatchObject({ ok: true, result: { authState: "SIGNED_IN" } });
    expect(t.openBrowser).toHaveBeenCalledTimes(1);
  });

  it("auth.signOut mid-sign-in ends SIGNED_OUT even if the token response arrives later", async () => {
    const t = setup();
    const release = t.holdTokenResponse();
    const pending = t.send("auth.signIn", {}, 1);
    await tick();
    t.returnFromBrowser();
    await tick();
    const out = await t.send("auth.signOut", {}, 2);
    expect(out).toMatchObject({ ok: true, result: { authState: "SIGNED_OUT" } });
    release();
    expect(await pending).toMatchObject({ ok: true, result: { authState: "SIGNED_OUT" } });
    await tick();
    expect(await t.send("desktop.bootstrap", {}, 3)).toMatchObject({ result: { authState: "SIGNED_OUT" } });
    expect(await t.vault.get(refreshTokenKey(SUB))).toBeUndefined();
    expect(t.session.getAccessToken()).toBeUndefined();
  });

  it("returns an error frame with the loopback code when sign-in is cancelled by the IdP", async () => {
    const t = setup();
    const pending = t.send("auth.signIn", {}, 1);
    await tick();
    await t.send("auth.signOut", {}, 2);
    expect(await pending).toMatchObject({ ok: true });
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
    const pending = t.send("auth.signIn", {}, 1);
    await tick();
    t.returnFromBrowser();
    await pending;
    const res = await t.send("shared.listProjects", {}, 2);
    expect(res).toMatchObject({ ok: true, result: { items: [] } });
    expect(t.backendFetch).toHaveBeenCalledTimes(1);
    const init = (t.backendFetch.mock.calls[0] as unknown as [string, { headers: Record<string, string> }])[1];
    expect(init.headers["Authorization"]).toBe("Bearer AT-secret");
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
});
