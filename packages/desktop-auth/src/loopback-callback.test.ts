import { connect } from "node:net";
import { describe, expect, it } from "vitest";
import { startLoopbackCallback, type LoopbackClock } from "./loopback-callback.js";

const canConnect = (port: number) =>
  new Promise<boolean>((resolve) => {
    const s = connect(port, "127.0.0.1");
    s.once("connect", () => (s.destroy(), resolve(true)));
    s.once("error", () => resolve(false));
  });

const portOf = (uri: string) => Number(new URL(uri).port);

function manualClock() {
  let fn: (() => void) | undefined;
  const clock: LoopbackClock = {
    setTimeout: (f) => ((fn = f), 1),
    clearTimeout: () => {
      fn = undefined;
    },
  };
  return { clock, fire: () => fn?.() };
}

describe("startLoopbackCallback", () => {
  it("binds 127.0.0.1 on a dynamic port and resolves a valid callback, then closes", async () => {
    const cb = await startLoopbackCallback({ expectedState: "st" });
    const u = new URL(cb.redirectUri);
    expect(u.hostname).toBe("127.0.0.1");
    expect(u.pathname).toBe("/callback");
    const port = portOf(cb.redirectUri);
    expect(port).toBeGreaterThan(0);

    const res = await fetch(`${cb.redirectUri}?code=SECRETCODE&state=st`);
    const body = await res.text();
    expect(res.status).toBe(200);
    expect(body).not.toContain("SECRETCODE");
    expect(body).not.toContain("st&");
    expect(body.toLowerCase()).not.toContain("<script");
    await expect(cb.result).resolves.toEqual({ code: "SECRETCODE" });
    expect(await canConnect(port)).toBe(false);
  });

  it("rejects STATE_MISMATCH without echoing values and closes", async () => {
    const cb = await startLoopbackCallback({ expectedState: "good" });
    const port = portOf(cb.redirectUri);
    const res = await fetch(`${cb.redirectUri}?code=abc123&state=EVILSTATE`);
    const body = await res.text();
    expect(body).not.toContain("abc123");
    expect(body).not.toContain("EVILSTATE");
    await expect(cb.result).rejects.toMatchObject({ code: "STATE_MISMATCH" });
    expect(await canConnect(port)).toBe(false);
  });

  it("rejects AUTH_DENIED on error param", async () => {
    const cb = await startLoopbackCallback({ expectedState: "st" });
    await fetch(`${cb.redirectUri}?error=access_denied&state=st`);
    await expect(cb.result).rejects.toMatchObject({ code: "AUTH_DENIED" });
  });

  it("returns 404 on other paths without consuming the one shot", async () => {
    const cb = await startLoopbackCallback({ expectedState: "st" });
    const other = new URL(cb.redirectUri);
    other.pathname = "/other";
    expect((await fetch(`${other}?code=c&state=st`)).status).toBe(404);
    await fetch(`${cb.redirectUri}?code=c&state=st`);
    await expect(cb.result).resolves.toEqual({ code: "c" });
  });

  it("supports a custom path", async () => {
    const cb = await startLoopbackCallback({ expectedState: "st", path: "/auth/cb" });
    expect(new URL(cb.redirectUri).pathname).toBe("/auth/cb");
    await fetch(`${cb.redirectUri}?code=c&state=st`);
    await expect(cb.result).resolves.toEqual({ code: "c" });
  });

  it("rejects AUTH_TIMEOUT on TTL expiry and closes", async () => {
    const { clock, fire } = manualClock();
    const cb = await startLoopbackCallback({ expectedState: "st", clock });
    const port = portOf(cb.redirectUri);
    fire();
    await expect(cb.result).rejects.toMatchObject({ code: "AUTH_TIMEOUT" });
    expect(await canConnect(port)).toBe(false);
  });

  it("rejects AUTH_CANCELLED on cancel() and closes", async () => {
    const cb = await startLoopbackCallback({ expectedState: "st" });
    const port = portOf(cb.redirectUri);
    cb.cancel();
    await expect(cb.result).rejects.toMatchObject({ code: "AUTH_CANCELLED" });
    expect(await canConnect(port)).toBe(false);
  });
});
