import { describe, expect, it, vi } from "vitest";
import { AuthSession, InMemoryCredentialVault, LoopbackCallbackError, refreshTokenKey, startLoopbackCallback } from "@mach-bim/desktop-auth";
import type { LoopbackCallback, LoopbackClock } from "@mach-bim/desktop-auth";
import { createAuthController } from "./auth.js";
import type { AbortableTokenFetch } from "./auth.js";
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
  const log = vi.fn<(line: string) => void>();
  const startLoopback = vi.fn(async () => fake.loopback);
  let nonce = "";
  const openBrowser = vi.fn(async (url: string) => {
    nonce = new URL(url).searchParams.get("nonce") ?? "";
  });
  const fetch = vi.fn<AbortableTokenFetch>(async () => {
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
    log,
  });
  return { controller, session, vault, fake, startLoopback, openBrowser, fetch, log };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("auth controller", () => {
  it.each(["launch", "token"] as const)("clears an expired session when the %s stage of reauthentication fails", async (stage) => {
    const t = setup();
    await t.session.signIn({ accessToken: "old-AT", refreshToken: "old-RT", expiresAt: NOW - 1, userId: USER, capabilities: [] });
    expect(t.controller.authState()).toBe("EXPIRED");
    if (stage === "launch") t.startLoopback.mockRejectedValueOnce(new Error("EADDRINUSE"));
    else t.fetch.mockRejectedValueOnce(new Error("offline"));
    await t.controller.signIn();
    if (stage === "token") {
      t.fake.resolve({ code: "c" });
      await tick();
    }
    expect(t.controller.authState()).toBe("SIGNED_OUT");
    expect(t.session.principalSummary().userId).toBeUndefined();
    expect(await t.vault.get(refreshTokenKey(USER))).toBeUndefined();
  });

  it("returns once the browser is open, then signs in from the background", async () => {
    const t = setup();
    expect(await t.controller.signIn()).toEqual({ ok: true });
    expect(t.controller.authState()).toBe("AUTHENTICATING");
    const authorize = new URL(t.openBrowser.mock.calls[0]![0]);
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:5555/callback");
    t.fake.resolve({ code: "the-code" });
    await tick();
    expect(t.controller.authState()).toBe("SIGNED_IN");
    expect(t.session.getAccessToken()).toBe("AT-secret");
    expect(await t.vault.get(refreshTokenKey(USER))).toBe("RT-secret");
    const body = new URLSearchParams(t.fetch.mock.calls[0]![1].body);
    expect(body.get("code")).toBe("the-code");
    expect(body.get("code_verifier")).toBeTruthy();
  });

  it("shares one flow between concurrent signIn calls", async () => {
    const t = setup();
    const [a, b] = await Promise.all([t.controller.signIn(), t.controller.signIn()]);
    expect(a).toEqual({ ok: true });
    expect(b).toEqual({ ok: true });
    expect(await t.controller.signIn()).toEqual({ ok: true });
    expect(t.openBrowser).toHaveBeenCalledTimes(1);
    expect(t.startLoopback).toHaveBeenCalledTimes(1);
  });

  it("returns CAPABILITY_NOT_ENABLED without config and never opens the browser", async () => {
    const t = setup({ config: undefined });
    expect(await t.controller.signIn()).toMatchObject({ ok: false, code: "CAPABILITY_NOT_ENABLED" });
    expect(t.openBrowser).not.toHaveBeenCalled();
    expect(t.controller.authState()).toBe("SIGNED_OUT");
  });

  it("returns INTERNAL when the loopback cannot bind and allows a retry", async () => {
    const t = setup();
    t.startLoopback.mockRejectedValueOnce(new Error("EADDRINUSE"));
    expect(await t.controller.signIn()).toMatchObject({ ok: false, code: "INTERNAL" });
    expect(t.controller.authState()).toBe("SIGNED_OUT");
    expect(await t.controller.signIn()).toEqual({ ok: true });
  });

  it("signOut with a stalled token fetch settles at once, aborts the fetch and discards the late response", async () => {
    const t = setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let signal: AbortSignal | undefined;
    t.fetch.mockImplementationOnce(async (_url, init) => {
      signal = init.signal;
      await gate;
      const nonce = new URL(t.openBrowser.mock.calls[0]![0]).searchParams.get("nonce")!;
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ access_token: "AT", refresh_token: "RT", id_token: idToken(nonce), token_type: "Bearer", expires_in: 60 }),
      };
    });
    await t.controller.signIn();
    t.fake.resolve({ code: "c" });
    await tick();
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(signal?.aborted).toBe(false);
    await t.controller.signOut();
    expect(signal?.aborted).toBe(true);
    expect(t.controller.authState()).toBe("SIGNED_OUT");
    release();
    await tick();
    expect(t.controller.authState()).toBe("SIGNED_OUT");
    expect(t.session.getAccessToken()).toBeUndefined();
    expect(await t.vault.get(refreshTokenKey(USER))).toBeUndefined();
  });

  it("signOut while waiting for the browser cancels the loopback", async () => {
    const t = setup();
    await t.controller.signIn();
    await t.controller.signOut();
    expect(t.fake.cancel).toHaveBeenCalled();
    await tick();
    expect(t.controller.authState()).toBe("SIGNED_OUT");
    expect(t.fetch).not.toHaveBeenCalled();
    expect(t.log).not.toHaveBeenCalled();
  });

  it("allows a fresh sign-in after signOut", async () => {
    const t = setup();
    await t.controller.signIn();
    await t.controller.signOut();
    await tick();
    t.startLoopback.mockResolvedValueOnce(fakeLoopback().loopback);
    await t.controller.signIn();
    expect(t.openBrowser).toHaveBeenCalledTimes(2);
    expect(t.controller.authState()).toBe("AUTHENTICATING");
  });

  it("ends SIGNED_OUT with one redacted log line on a nonce mismatch", async () => {
    const t = setup({
      tokenResponse: () => ({ access_token: "AT", id_token: idToken("wrong"), token_type: "Bearer", expires_in: 60 }),
    });
    await t.controller.signIn();
    t.fake.resolve({ code: "c" });
    await tick();
    expect(t.controller.authState()).toBe("SIGNED_OUT");
    expect(t.session.getAccessToken()).toBeUndefined();
    expect(t.log).toHaveBeenCalledTimes(1);
    expect(t.log.mock.calls[0]![0]).toContain("ID_TOKEN_CLAIM_INVALID");
  });

  it("logs a token endpoint failure without any secret", async () => {
    const t = setup();
    t.fetch.mockResolvedValueOnce({ ok: false, status: 500, text: async () => "boom RT-secret" });
    await t.controller.signIn();
    t.fake.resolve({ code: "c" });
    await tick();
    expect(t.controller.authState()).toBe("SIGNED_OUT");
    expect(t.log.mock.calls[0]![0]).toContain("TOKEN_ENDPOINT_ERROR");
    expect(t.log.mock.calls[0]![0]).not.toContain("secret");
  });

  it("a wrong callback state sends no token request; the TTL ends the flow SIGNED_OUT", async () => {
    const timers: Array<() => void> = [];
    const clock: LoopbackClock = { setTimeout: (fn) => (timers.push(fn), timers.length), clearTimeout: () => undefined };
    const t = setup();
    const real = vi.fn((o: Parameters<typeof startLoopbackCallback>[0]) => startLoopbackCallback({ ...o, clock }));
    const session = new AuthSession({ vault: new InMemoryCredentialVault(), now: () => NOW });
    let status = 0;
    const log = vi.fn<(line: string) => void>();
    let redirect = "";
    const controller = createAuthController({
      config,
      session,
      fetch: t.fetch,
      now: () => NOW,
      startLoopback: real,
      log,
      openBrowser: async (url) => {
        redirect = new URL(url).searchParams.get("redirect_uri")!;
      },
    });
    expect(await controller.signIn()).toEqual({ ok: true });
    status = (await fetch(`${redirect}?code=x&state=wrong`)).status;
    expect(status).toBe(400);
    expect(controller.authState()).toBe("AUTHENTICATING");
    timers[0]!();
    await tick();
    expect(t.fetch).not.toHaveBeenCalled();
    expect(controller.authState()).toBe("SIGNED_OUT");
    expect(log.mock.calls[0]![0]).toContain("AUTH_TIMEOUT");
  });

  it("an IdP error callback sends no token request and ends SIGNED_OUT", async () => {
    const t = setup();
    const log = vi.fn<(line: string) => void>();
    const controller = createAuthController({
      config,
      session: t.session,
      fetch: t.fetch,
      now: () => NOW,
      startLoopback: startLoopbackCallback,
      log,
      openBrowser: async (url) => {
        const u = new URL(url);
        const redirect = u.searchParams.get("redirect_uri")!;
        void fetch(`${redirect}?error=access_denied&state=${u.searchParams.get("state")!}`);
      },
    });
    expect(await controller.signIn()).toEqual({ ok: true });
    await new Promise((r) => setTimeout(r, 50));
    expect(log.mock.calls[0]![0]).toContain("AUTH_DENIED");
    expect(t.fetch).not.toHaveBeenCalled();
    expect(controller.authState()).toBe("SIGNED_OUT");
  });
});
