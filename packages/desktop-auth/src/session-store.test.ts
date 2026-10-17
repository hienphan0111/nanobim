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
});
