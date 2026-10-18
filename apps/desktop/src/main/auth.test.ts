import { describe, expect, it, vi } from "vitest";
import { AuthSession, InMemoryCredentialVault, LoopbackCallbackError, refreshTokenKey, startLoopbackCallback } from "@mach-bim/desktop-auth";
import type { LoopbackCallback, LoopbackClock, TokenFetch } from "@mach-bim/desktop-auth";
import { createAuthController } from "./auth.js";
import type { DesktopConfig } from "./desktop-config.js";

const config: DesktopConfig = {
  issuer: "https://idp.example",
  authorizationEndpoint: "https://idp.example/authorize",
  tokenEndpoint: "https://idp.example/token",
  clientId: "desktop",
  scopes: ["openid"],
  apiBaseUrl: "https://api.example",
};
const NOW = 1_800_000_000_000;
const USER = "user-1";

function idToken(nonce: string, over: Record<string, unknown> = {}): string {
  const claims = { iss: config.issuer, aud: config.clientId, nonce, sub: USER, iat: NOW / 1000, exp: NOW / 1000 + 600, ...over };
  return `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
}

/** Manually driven loopback so tests decide when the browser "returns". */
function fakeLoopback() {
  let resolve!: (v: { code: string }) => void;
  let reject!: (e: Error) => void;
  const result = new Promise<{ code: string }>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  result.catch(() => undefined);
  const cancel = vi.fn(() => reject(new LoopbackCallbackError("AUTH_CANCELLED")));
  const loopback: LoopbackCallback = { redirectUri: "http://127.0.0.1:5555/callback", result, cancel };
  return { loopback, resolve, cancel };
}

function setup(over: { tokenResponse?: (nonce: string) => unknown; config?: DesktopConfig | undefined } = {}) {
  const vault = new InMemoryCredentialVault();
  const session = new AuthSession({ vault, now: () => NOW });
  const fake = fakeLoopback();
  const startLoopback = vi.fn(async () => fake.loopback);
  let nonce = "";
  const openBrowser = vi.fn(async (url: string) => {
    nonce = new URL(url).searchParams.get("nonce") ?? "";
  });
  const fetch = vi.fn<TokenFetch>(async () => {
    const body = over.tokenResponse?.(nonce) ?? {
      access_token: "AT-secret",
      refresh_token: "RT-secret",
      id_token: idToken(nonce),
      token_type: "Bearer",
      expires_in: 3600,
    };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  });
  const controller = createAuthController({
    config: "config" in over ? over.config : config,
    session,
    openBrowser,
    fetch,
    now: () => NOW,
    startLoopback,
  });
  return { controller, session, vault, fake, startLoopback, openBrowser, fetch };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("auth controller", () => {
  it("signs in through PKCE, exchanges the code and stores the session", async () => {
    const t = setup();
    const p = t.controller.signIn();
    await tick();
    expect(t.controller.authState()).toBe("AUTHENTICATING");
    const authorize = new URL(t.openBrowser.mock.calls[0]![0]);
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:5555/callback");
    t.fake.resolve({ code: "the-code" });
    expect(await p).toEqual({ ok: true });
    expect(t.controller.authState()).toBe("SIGNED_IN");
    expect(t.session.getAccessToken()).toBe("AT-secret");
    expect(await t.vault.get(refreshTokenKey(USER))).toBe("RT-secret");
    const body = new URLSearchParams(t.fetch.mock.calls[0]![1].body);
    expect(body.get("code")).toBe("the-code");
    expect(body.get("code_verifier")).toBeTruthy();
  });

  it("shares one flow between concurrent signIn calls", async () => {
    const t = setup();
    const a = t.controller.signIn();
    const b = t.controller.signIn();
    await tick();
    t.fake.resolve({ code: "c" });
    expect(await a).toEqual(await b);
    expect(t.openBrowser).toHaveBeenCalledTimes(1);
    expect(t.startLoopback).toHaveBeenCalledTimes(1);
  });

  it("returns CAPABILITY_NOT_ENABLED without config and never opens the browser", async () => {
    const t = setup({ config: undefined });
    expect(await t.controller.signIn()).toMatchObject({ ok: false, code: "CAPABILITY_NOT_ENABLED" });
    expect(t.openBrowser).not.toHaveBeenCalled();
    expect(t.controller.authState()).toBe("SIGNED_OUT");
  });

  it("signOut mid-sign-in resolves signed out and discards a late token response", async () => {
    const t = setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    t.fetch.mockImplementationOnce(async () => {
      await gate;
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ access_token: "AT", refresh_token: "RT", id_token: idToken(new URL(t.openBrowser.mock.calls[0]![0]).searchParams.get("nonce")!), token_type: "Bearer", expires_in: 60 }),
      };
    });
    const p = t.controller.signIn();
    await tick();
    t.fake.resolve({ code: "c" });
    await tick();
    expect(t.fetch).toHaveBeenCalledTimes(1);
    await t.controller.signOut();
    release();
    expect(await p).toEqual({ ok: true });
    await tick();
    expect(t.controller.authState()).toBe("SIGNED_OUT");
    expect(t.session.getAccessToken()).toBeUndefined();
    expect(await t.vault.get(refreshTokenKey(USER))).toBeUndefined();
  });

  it("signOut while waiting for the browser cancels the loopback", async () => {
    const t = setup();
    const p = t.controller.signIn();
    await tick();
    await t.controller.signOut();
    expect(t.fake.cancel).toHaveBeenCalled();
    expect(await p).toEqual({ ok: true });
    expect(t.controller.authState()).toBe("SIGNED_OUT");
    expect(t.fetch).not.toHaveBeenCalled();
  });

  it("allows a fresh sign-in after signOut", async () => {
    const t = setup();
    const first = t.controller.signIn();
    await tick();
    await t.controller.signOut();
    await first;
    t.startLoopback.mockResolvedValueOnce(fakeLoopback().loopback);
    const second = t.controller.signIn();
    await tick();
    expect(t.openBrowser).toHaveBeenCalledTimes(2);
    expect(t.controller.authState()).toBe("AUTHENTICATING");
    void second;
  });

  it("fails with ID_TOKEN_CLAIM_INVALID on a nonce mismatch and stays signed out", async () => {
    const t = setup({
      tokenResponse: () => ({ access_token: "AT", id_token: idToken("wrong"), token_type: "Bearer", expires_in: 60 }),
    });
    const p = t.controller.signIn();
    await tick();
    t.fake.resolve({ code: "c" });
    expect(await p).toMatchObject({ ok: false, code: "ID_TOKEN_CLAIM_INVALID" });
    expect(t.controller.authState()).toBe("SIGNED_OUT");
    expect(t.session.getAccessToken()).toBeUndefined();
  });

  it("maps a token endpoint failure and leaves no secret in the message", async () => {
    const t = setup();
    t.fetch.mockResolvedValueOnce({ ok: false, status: 500, text: async () => "boom RT-secret" });
    const p = t.controller.signIn();
    await tick();
    t.fake.resolve({ code: "c" });
    const outcome = await p;
    expect(outcome).toMatchObject({ ok: false, code: "TOKEN_ENDPOINT_ERROR" });
    expect(JSON.stringify(outcome)).not.toContain("secret");
  });

  it("does not request tokens when the callback state is wrong; the TTL ends the flow", async () => {
    const timers: Array<() => void> = [];
    const clock: LoopbackClock = { setTimeout: (fn) => (timers.push(fn), timers.length), clearTimeout: () => undefined };
    const t = setup();
    const real = vi.fn((o: Parameters<typeof startLoopbackCallback>[0]) => startLoopbackCallback({ ...o, clock }));
    const session = new AuthSession({ vault: new InMemoryCredentialVault(), now: () => NOW });
    let status = 0;
    const controller = createAuthController({
      config,
      session,
      fetch: t.fetch,
      now: () => NOW,
      startLoopback: real,
      openBrowser: async (url) => {
        const redirect = new URL(url).searchParams.get("redirect_uri")!;
        status = (await fetch(`${redirect}?code=x&state=wrong`)).status;
        timers[0]!();
      },
    });
    expect(await controller.signIn()).toMatchObject({ ok: false, code: "AUTH_TIMEOUT" });
    expect(status).toBe(400);
    expect(t.fetch).not.toHaveBeenCalled();
    expect(controller.authState()).toBe("SIGNED_OUT");
  });

  it("reports AUTH_DENIED from an IdP error callback without a token request", async () => {
    const t = setup();
    const controller = createAuthController({
      config,
      session: t.session,
      fetch: t.fetch,
      now: () => NOW,
      startLoopback: startLoopbackCallback,
      openBrowser: async (url) => {
        const u = new URL(url);
        const redirect = u.searchParams.get("redirect_uri")!;
        await fetch(`${redirect}?error=access_denied&state=${u.searchParams.get("state")!}`);
      },
    });
    expect(await controller.signIn()).toMatchObject({ ok: false, code: "AUTH_DENIED" });
    expect(t.fetch).not.toHaveBeenCalled();
    expect(controller.authState()).toBe("SIGNED_OUT");
  });
});
