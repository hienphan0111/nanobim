import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { AuthSession, InMemoryCredentialVault, type TokenSet } from "./session-store.js";

const tokens: TokenSet = {
  accessToken: "ACCESS-SECRET",
  refreshToken: "REFRESH-SECRET",
  expiresAt: 1000,
  userId: "u1",
  capabilities: ["read", "write"],
};

const setup = () => {
  const vault = new InMemoryCredentialVault();
  const clock = { t: 0 };
  const session = new AuthSession({ vault, now: () => clock.t });
  return { vault, clock, session };
};

const deferred = () => {
  let resolve = () => {};
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
};

describe("AuthSession", () => {
  it("starts signed out", () => {
    const { session } = setup();
    expect(session.state()).toBe("SIGNED_OUT");
    expect(session.getAccessToken()).toBeUndefined();
  });

  it("keeps the refresh token only in the vault", async () => {
    const { session, vault } = setup();
    await session.signIn(tokens);
    expect(session.state()).toBe("SIGNED_IN");
    expect(session.getAccessToken()).toBe("ACCESS-SECRET");
    expect(await vault.get("mach-bim/refresh/u1")).toBe("REFRESH-SECRET");
    expect(await vault.get("mach-bim/access/u1")).toBeUndefined();
  });

  it("never writes the access token to the vault", async () => {
    const stored: string[] = [];
    const vault = new InMemoryCredentialVault();
    const spy = {
      get: (k: string) => vault.get(k),
      delete: (k: string) => vault.delete(k),
      set: (k: string, v: string) => (stored.push(v), vault.set(k, v)),
    };
    await new AuthSession({ vault: spy, now: () => 0 }).signIn(tokens);
    expect(stored).toEqual(["REFRESH-SECRET"]);
  });

  it("expires via the injected clock", async () => {
    const { session, clock } = setup();
    await session.signIn(tokens);
    clock.t = 999;
    expect(session.state()).toBe("SIGNED_IN");
    clock.t = 1000;
    expect(session.state()).toBe("EXPIRED");
    expect(session.getAccessToken()).toBeUndefined();
  });

  it("returns only the principal summary", async () => {
    const { session, clock } = setup();
    await session.signIn(tokens);
    expect(session.principalSummary()).toEqual({
      authState: "SIGNED_IN",
      userId: "u1",
      capabilities: ["read", "write"],
    });
    clock.t = 5000;
    expect(session.principalSummary().authState).toBe("EXPIRED");
  });

  it("does not leak tokens through serialization or inspection", async () => {
    const { session } = setup();
    await session.signIn(tokens);
    for (const out of [JSON.stringify(session), String(session), inspect(session), `${inspect(session, { showHidden: true })}`]) {
      expect(out).not.toContain("ACCESS-SECRET");
      expect(out).not.toContain("REFRESH-SECRET");
    }
    expect(JSON.parse(JSON.stringify(session))).toEqual(session.principalSummary());
  });

  it("clear wipes memory and the vault entry", async () => {
    const { session, vault } = setup();
    await session.signIn(tokens);
    await session.clear();
    expect(session.state()).toBe("SIGNED_OUT");
    expect(session.getAccessToken()).toBeUndefined();
    expect(await vault.get("mach-bim/refresh/u1")).toBeUndefined();
  });

  it("removes the previous user's refresh token on user switch", async () => {
    const { session, vault } = setup();
    await session.signIn(tokens);
    await session.signIn({ ...tokens, userId: "u2", refreshToken: "R2" });
    expect(await vault.get("mach-bim/refresh/u1")).toBeUndefined();
    expect(await vault.get("mach-bim/refresh/u2")).toBe("R2");
  });

  it("clear invalidates an in-flight sign-in and removes its credential", async () => {
    const vault = new InMemoryCredentialVault();
    const entered = deferred();
    const release = deferred();
    const session = new AuthSession({
      now: () => 0,
      vault: {
        get: (key) => vault.get(key),
        delete: (key) => vault.delete(key),
        set: async (key, value) => {
          entered.resolve();
          await release.promise;
          await vault.set(key, value);
        },
      },
    });
    const signingIn = session.signIn(tokens);
    await entered.promise;
    const clearing = session.clear();
    release.resolve();
    await signingIn;
    expect(session.getAccessToken()).toBeUndefined();
    await clearing;
    expect(session.state()).toBe("SIGNED_OUT");
    expect(await vault.get("mach-bim/refresh/u1")).toBeUndefined();
  });

  it("serializes overlapping user switches without orphaning credentials", async () => {
    const { session, vault } = setup();
    await Promise.all([
      session.signIn(tokens),
      session.signIn({ ...tokens, userId: "u2", refreshToken: "R2" }),
    ]);
    expect(session.principalSummary().userId).toBe("u2");
    expect(await vault.get("mach-bim/refresh/u1")).toBeUndefined();
    expect(await vault.get("mach-bim/refresh/u2")).toBe("R2");
  });

  it("allows a new sign-in after pending clear finishes deleting the old credential", async () => {
    const vault = new InMemoryCredentialVault();
    const entered = deferred();
    const release = deferred();
    const session = new AuthSession({
      now: () => 0,
      vault: {
        get: (key) => vault.get(key),
        set: (key, value) => vault.set(key, value),
        delete: async (key) => {
          entered.resolve();
          await release.promise;
          await vault.delete(key);
        },
      },
    });
    await session.signIn(tokens);
    const clearing = session.clear();
    await entered.promise;
    expect(session.getAccessToken()).toBeUndefined();
    const signingIn = session.signIn({ ...tokens, refreshToken: "R2" });
    release.resolve();
    await Promise.all([clearing, signingIn]);
    expect(session.state()).toBe("SIGNED_IN");
    expect(await vault.get("mach-bim/refresh/u1")).toBe("R2");
  });

  it("removes a stale refresh credential when signing in without one", async () => {
    const { session, vault } = setup();
    await session.signIn(tokens);
    await session.signIn({ ...tokens, refreshToken: undefined });
    expect(session.state()).toBe("SIGNED_IN");
    expect(await vault.get("mach-bim/refresh/u1")).toBeUndefined();
  });

  it("wipes memory immediately and retries a failed credential deletion", async () => {
    const vault = new InMemoryCredentialVault();
    let failDelete = true;
    const session = new AuthSession({
      now: () => 0,
      vault: {
        get: (key) => vault.get(key),
        set: (key, value) => vault.set(key, value),
        delete: async (key) => {
          if (failDelete) throw new Error("vault unavailable");
          await vault.delete(key);
        },
      },
    });
    await session.signIn(tokens);
    const clearing = session.clear();
    expect(session.principalSummary()).toEqual({
      authState: "SIGNED_OUT", userId: undefined, capabilities: [],
    });
    expect(session.getAccessToken()).toBeUndefined();
    await expect(clearing).rejects.toThrow("vault unavailable");
    failDelete = false;
    await session.clear();
    expect(await vault.get("mach-bim/refresh/u1")).toBeUndefined();
    await session.signIn(tokens);
    expect(session.state()).toBe("SIGNED_IN");
  });
});
